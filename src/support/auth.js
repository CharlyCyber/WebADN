// Acceso al dashboard cuando está expuesto (AUTH_TOKEN definido):
//  - API / scripts: cabecera  Authorization: Bearer <AUTH_TOKEN>
//  - Navegador: formulario en /login que deja una cookie de sesión firmada.
// La cookie es un HMAC derivado del token: no hay estado en el servidor, sobrevive a
// reinicios y deja de valer en cuanto se cambia AUTH_TOKEN.

import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "webadn_session";
const SESSION_MAX_AGE_S = 60 * 60 * 24 * 30;

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function sessionValue(token) {
  return createHmac("sha256", String(token)).update("webadn-dashboard-session-v1").digest("hex");
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function checkPassword(token, candidate) {
  return Boolean(token) && typeof candidate === "string" && safeEqual(candidate, token);
}

/** ¿La petición trae credenciales válidas (Bearer o cookie de sesión)? */
export function isAuthorized(token, headers = {}) {
  if (!token) return true;
  const auth = headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ") && safeEqual(auth.slice(7), token)) return true;
  const cookie = parseCookies(headers.cookie)[SESSION_COOKIE];
  return Boolean(cookie) && safeEqual(cookie, sessionValue(token));
}

export function sessionCookie(token, { secure = false } = {}) {
  return `${SESSION_COOKIE}=${sessionValue(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_S}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function loginPage({ error = "" } = {}) {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<meta name="theme-color" content="#16110f" />
<title>WebADN — acceso</title>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500&display=swap" rel="stylesheet" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 20px; background: radial-gradient(900px 600px at 88% 112%, rgba(255,61,94,.30), transparent 55%), linear-gradient(165deg, #241a16, #100c0a); color: #1b1713; font-family: "Outfit", system-ui, -apple-system, "Segoe UI", sans-serif; }
  form { width: min(100%, 380px); display: grid; gap: 16px; padding: 30px 26px; background: linear-gradient(180deg, #ffffff, #f0ece6); border: 1px solid #e3ddd3; border-radius: 28px; box-shadow: inset 0 1px 0 #fff, 0 3px 0 #c9c2b6, 0 34px 60px -24px rgba(0,0,0,.8); }
  h1 { margin: 0; font-size: 2rem; font-weight: 400; letter-spacing: -0.02em; }
  h1::first-letter { color: #ff3d5e; }
  p { margin: 0; color: #71685d; font-size: 0.9rem; line-height: 1.5; }
  label { display: grid; gap: 8px; font-size: 0.85rem; color: #71685d; }
  input { min-height: 52px; padding: 0 18px; font-size: 16px; color: #1b1713; background: #ffffff; border: 1px solid #ddd6cc; border-radius: 18px; box-shadow: inset 0 2px 5px rgba(27,23,19,.08); }
  input:focus-visible, button:focus-visible { outline: 2px solid #ff3d5e; outline-offset: 2px; }
  button { min-height: 54px; font: 500 1rem inherit; font-family: inherit; color: #fff; background: linear-gradient(180deg, #ff7186, #ff3d5e 55%, #e11d48); border: 0; border-radius: 999px; cursor: pointer; box-shadow: inset 0 1px 0 rgba(255,255,255,.55), 0 4px 0 #9f1239; }
  button:active { transform: translateY(3px); box-shadow: inset 0 1px 0 rgba(255,255,255,.55), 0 1px 0 #9f1239; }
  .error { color: #d92d20; }
</style>
</head>
<body>
<form method="post" action="/login">
  <h1>webadn</h1>
  <p>Este dashboard es privado. Introduce la contraseña.</p>
  <label>Contraseña
    <input type="password" name="password" autocomplete="current-password" required autofocus />
  </label>
  ${error ? `<p class="error" role="alert">${error}</p>` : ""}
  <button type="submit">Entrar</button>
</form>
</body>
</html>`;
}
