// 서버 전용: 운영·개발 서버 쓰기용 토큰을 서버별로 나눠 프로세스 메모리에만 보관함
// 토큰·이메일·로그인 키·상류 주소는 로그와 응답에 노출하지 않음
import type { CityServer } from "@/types/city";

export class UpstreamConfigError extends Error {}
export class UpstreamAuthError extends Error {}

export const CITY_API_TIMEOUT_MS = 10_000;

const SERVER_ENV = {
  prod: { name: "CITY_API_PROD_BASE_URL", label: "운영" },
  dev: { name: "CITY_API_DEV_BASE_URL", label: "개발" },
} as const;

// 서버별 기준 주소를 요청 시점에 읽고, 비었거나 http(s) 주소가 아니면 설정 오류로 처리함
export const getCityApiBaseUrl = (server: CityServer) => {
  const { name, label } = SERVER_ENV[server];
  const value = process.env[name];
  let valid = false;
  try {
    valid = !!value && ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    valid = false;
  }
  if (!value || !valid) {
    throw new UpstreamConfigError(
      `서버 설정 오류: ${label} 서버 주소가 설정되지 않았습니다.`,
    );
  }
  return value.replace(/\/+$/, "");
};

const getLoginEnv = (server: CityServer, name: string) => {
  const value = process.env[name];
  if (!value) {
    throw new UpstreamConfigError(
      `서버 설정 오류: ${SERVER_ENV[server].label} 서버 로그인 계정이 설정되지 않았습니다.`,
    );
  }
  return value;
};

// 운영은 키 헤더와 JSON 본문, 개발은 이메일 쿼리만 받는 서로 다른 로그인 API를 씀
const buildLoginRequest = (server: CityServer): { url: string; init: RequestInit } => {
  const base = getCityApiBaseUrl(server);
  if (server === "prod") {
    return {
      url: `${base}/api/v1/auth/test-login`,
      init: {
        headers: {
          "Content-Type": "application/json",
          "X-Test-Login-Key": getLoginEnv(server, "CITY_API_PROD_LOGIN_KEY"),
        },
        body: JSON.stringify({ email: getLoginEnv(server, "CITY_API_PROD_LOGIN_EMAIL") }),
      },
    };
  }
  const email = encodeURIComponent(getLoginEnv(server, "CITY_API_TEST_EMAIL"));
  return { url: `${base}/api/v1/dev/test-login?email=${email}`, init: {} };
};

type TokenState = { accessToken: string | null; inflight: Promise<string> | null };

const tokens: Record<CityServer, TokenState> = {
  prod: { accessToken: null, inflight: null },
  dev: { accessToken: null, inflight: null },
};

const requestToken = async (server: CityServer) => {
  const { url, init } = buildLoginRequest(server);
  let token: unknown;
  try {
    const response = await fetch(url, {
      ...init,
      method: "POST",
      cache: "no-store",
      // 리다이렉트는 따라가지 않고 발급 실패로 처리함
      redirect: "error",
      signal: AbortSignal.timeout(CITY_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error();
    const body = (await response.json()) as { data?: { accessToken?: unknown } };
    token = body?.data?.accessToken;
  } catch {
    throw new UpstreamAuthError();
  }
  if (typeof token !== "string" || !token) throw new UpstreamAuthError();
  tokens[server].accessToken = token;
  return token;
};

// 동시에 필요해도 서버별 발급 요청은 한 건만 나감
const issue = (server: CityServer) => {
  const state = tokens[server];
  if (!state.inflight) {
    state.inflight = requestToken(server).finally(() => {
      state.inflight = null;
    });
  }
  return state.inflight;
};

const toAuthorization = (token: string) =>
  token.startsWith("Bearer ") ? token : `Bearer ${token}`;

// 토큰이 필요한 상류 호출을 감싸고 401이면 재발급 후 정확히 1회만 재시도함
export async function withCityApiToken(
  server: CityServer,
  call: (authorization: string) => Promise<Response>,
): Promise<Response> {
  const state = tokens[server];
  const used = state.accessToken ?? (await issue(server));
  const response = await call(toAuthorization(used));
  if (response.status !== 401) return response;

  // 다른 요청이 이미 새 토큰을 받았다면 비우지 않고 그 토큰으로 재시도만 함
  if (state.accessToken === used) state.accessToken = null;
  const fresh = state.accessToken ?? (await issue(server));
  const retry = await call(toAuthorization(fresh));
  if (retry.status === 401) throw new UpstreamAuthError();
  return retry;
}
