# Auditoría de seguridad, calidad y eficiencia — 2026-12-27

Método (skills `security-audit` + `no-mistakes`):
- Barrido offline de solo lectura sobre el árbol: secretos, `.env` trackeados,
  patrones de inyección, sinks `innerHTML`, `child_process`, cabeceras, auth,
  Docker y CI. Sin payloads ni escaneos de terceros. El `npm audit` de
  producción envía el árbol de dependencias al registro npm (nunca código).
- Triage en tres estados: **confirmed** (evidencia inequívoca),
  **needs-review** (patrón de riesgo a verificar source→sink) y
  **preventive** (hardening, no es vulnerabilidad por sí solo).
- Validación estilo no-mistakes aplicada a mano (el binario `no-mistakes` no
  está en este entorno): revisión de los cambios + `npm run check` + tests de
  comportamiento (interfaces públicas, sin tests de grep de código).

## Checklist (extracto de los 19 puntos, solo los aplicables a un dashboard Node)

| Punto | Estado | Evidencia / nota |
|---|---|---|
| P3 .env en git | ✅ PASS | Solo `.env.example` trackeado |
| P4 claves hardcodeadas | ✅ PASS | Sin coincidencias en `src/`, `public/`, `landing/` |
| P5 claves en historial | ⚠️ NO CUBIERTO | No se recorrieron todos los blobs históricos (`history_scan` no ejecutado); sin hallazgos en el árbol actual |
| P6 secretos en logs | ✅ PASS | Sin `console.*` con token/password/secret |
| P8 debug en prod | ✅ PASS | Sin source maps trackeados ni flags de debug |
| P9 rutas de prueba | ✅ PASS | Sin rutas `/test` `/debug` |
| P10 cabeceras | ✅ PASS (mejorado) | CSP + `nosniff` + `X-Frame-Options` ya existían; se añaden **HSTS** y **`frame-ancestors 'none'`** (preventive) |
| P11 CORS | ✅ PASS | Sin cabeceras CORS: mismo origen únicamente |
| P12 login | ✅ PASS | Comparación en tiempo constante (`timingSafeEqual`), cookie de sesión HMAC `HttpOnly; SameSite=Lax`, `Secure` tras HTTPS |
| P13 rate limit login | ✅ PASS | 5 intentos/min/IP + cupo de extracción separado |
| P14–P16 permisos/aislamiento | ✅ N/A por diseño | Dashboard monousuario: sin AUTH_TOKEN solo escucha en loopback o no arranca en Render; con token, deny-by-default |
| P18 validación de entrada | ✅ PASS | URLs públicas validadas contra SSRF (DNS + redirects), límites de body (3 MB API / 4 KB login), `run` con regex estricta, anti path-traversal en estáticos y capturas |
| P19 inyección | ✅ PASS | Sin queries SQL (no hay BD); único `child_process` = `execFileSync("npm", […args fijos])` en autoInstall, sin input de usuario |
| Extra: dependencias | ✅ PASS | `npm audit --production`: **0 vulnerabilidades** (info/low/moderate/high/critical) |

## Needs-review → veredicto tras source→sink

- **`innerHTML` con interpolaciones en `public/app.js`** — La mayoría ya pasan
  por `esc()` y `safeColor()`. Quedaban valores numéricos crudos (`s.hVh`,
  `s.cols`, contadores de movimiento) procedentes de la huella JSON. Riesgo
  real: bajo (el atacante necesitaría controlar la huella que el propio
  usuario autenticado carga; auto-XSS en contexto monousuario). **Arreglado**
  como preventive: coerción `num0()` + `esc()` en todas esas interpolaciones.
- **TOCTOU DNS en la validación SSRF** — Se valida el host antes de navegar y
  el resolver puede devolver otra IP al conectar (rebinding). Arquitectura
  ya aceptada (validación también en handler de rutas para el documento).
  Sin cambio en esta pasada; queda como riesgo residual documentado.
- **Errores 500 devuelven `error.message`** — Fuga menor de detalle interno
  a un cliente ya autenticado. Preventive, sin cambio (útil en local).

## Preventive (sin cambio aplicado, a propósito)

- **Docker como root**: documentado en el Dockerfile (discos de Render +
  Chromium `--no-sandbox`). Cambiarlo exige probar el montaje en Render.
- **Imagen sin digest** (`playwright:v1.60.0-noble`) y **actions de CI por tag**
  (`@v4`): fijar por SHA/digest es supply-chain hardening futuro.
- **CI con `npm audit` en `continue-on-error`**: un CVE high no bloquea el CI.
  Subir a bloqueante cuando el verde sea estable.
- **Sin HSTS en login HTTP local**: el header se ignora en `http://` localhost;
  en Render la TLS la termina la plataforma.

## Calidad (no-mistakes)

- ✅ `npm run check` verde. Tests: 143+ en verde local; los 7 fallos locales
  son preexistentes por no estar `playwright` instalado en el sandbox (CI sí
  instala Chromium).
- **Código muerto retirado**: `trimEvidenceForSSE` (definida y sin ningún
  uso) en `src/server.js`; correlación de respuestas redundante en
  `networkCapture.js` simplificada conservando comportamiento (tests verdes).
- **Sin lint**: solo existe `node --check` (sintaxis). Un lint real
  (biome/eslint) queda propuesto, no aplicado: es decisión de config del repo.
- **Monolitos**: `probeLib.js` (1059 líneas) y `server.js` (659) concentran
  mucha lógica; refactorizarlos es trabajo aparte con riesgo, no de esta pasada.
- La lista manual de ficheros en el script `check` de package.json es frágil
  (hay que acordarse de cada módulo nuevo); se actualizó con
  `support/httpHeaders.js`. Migrar a glob (`node --check` por descubrimiento)
  queda propuesto.

## Eficiencia (aplicado)

- **Tilt 3D**: `pointermove` ya no recalcula en cada evento; se coalesce con
  `requestAnimationFrame` (un cálculo por frame como máximo).
- **Estáticos**: `ETag` débil + `Cache-Control: no-cache` en `serveStatic`
  (revalidación 304 sin cuerpo, nunca CSS/JS viejo). Capturas con
  `private, max-age=3600` (la galería las pide en ráfaga).
- **No aplicado (riesgo)**: paralelizar las sondas secuenciales del scraper y
  trocear `probeLib`/`server.js` — mejoras grandes que piden su propio ciclo
  de tests con navegador real.

## Cambios de esta pasada (con aprobación del usuario)

Seguridad/calidad: cabeceras HSTS + `frame-ancestors` (módulo puro
`src/support/httpHeaders.js`, respetando `ALLOW_EMBED`), escape numérico en
`public/app.js`, código muerto retirado. Eficiencia: tilt con rAF, ETag en
estáticos. UI: restyle Quantix del dashboard (panel claro sobre fondo cálido
oscuro, acento coral, tarjetas carbón/gris, login a juego) conservando la
hélice 3D, el tilt y `prefers-reduced-motion`.

## No cubierto

Historial git completo (P5 profundo), cabeceras en vivo contra el despliegue
(no se hizo petición al sitio en producción), versión real del runtime en el
servidor, configuración de Render más allá de `render.yaml`, ni pentest.
Nada de esto sustituye un pentest; cubre lo conocido, no bugs
desconocidos.
