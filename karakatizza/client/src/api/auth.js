export function getAdminToken() {
  return localStorage.getItem("adminToken") || "";
}

export function getAdminHeaders(extraHeaders = {}) {
  const token = getAdminToken();

  return {
    ...extraHeaders,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function requireAdminLogin(token) {
  if (getAdminToken() === token) {
    localStorage.removeItem("adminToken");
    if (window.location.pathname !== "/admin-login") {
      window.location.replace("/admin-login");
    }
  }
  return new Error("Увійдіть в адмінку повторно");
}

export async function adminFetch(url, options = {}) {
  const token = getAdminToken();
  if (!token) throw requireAdminLogin(token);

  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(url, {
    ...options,
    headers,
    cache: "no-store",
    redirect: "error",
  });

  if (response.status === 401) throw requireAdminLogin(token);
  if (response.status === 403) throw new Error("Недостатньо прав адміністратора");
  return response;
}
