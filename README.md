# PVPC MCP

Consulta los precios horarios oficiales del PVPC y calcula cuándo conviene poner
un aparato o recargar un coche. Solo lectura: no entra en Curenergía, no pide
credenciales y no controla enchufes, aparatos ni cargadores.

## Qué expone

| Herramienta | Para qué sirve |
| --- | --- |
| `pvpc_precios` | Horas más baratas (incluye empates), más cara, media y serie completa. `fecha: "hoy"` o `"manana"`, opcional `solo_restantes`. |
| `pvpc_mejor_franja` | Franja continua de mínimo coste desde ahora. Para lavadora y secadora: `duracion_minutos: 300`. Sin potencia supone consumo uniforme y no da importe en euros. Se pueden indicar fases con distinta potencia. |
| `pvpc_recarga_coche` | Franja continua para cargar, por ejemplo `energia_red_kwh: 20`, `potencia_kw: 3.7` y hora límite opcional. Para energía de batería se requiere una eficiencia explícita. |

Los dos planificadores aceptan `periodo` (`hoy`, `manana`, `hasta_manana`) y
límites ISO 8601 con offset, p. ej. `2026-12-05T08:00:00+01:00`.
Optimizan el coste de todas las fases de la franja, incluyendo partes de una
hora; en empate eligen el inicio más temprano. Las recomendaciones muestran
inicio y fin en hora peninsular, incluso en los días de 23 o 25 horas. Si falta
mañana, no rellena huecos: puede mostrar una recomendación **provisional** con
los precios ya publicados, sin afirmar que sea la mejor entre los dos días.

### Datos y límites

Fuente: **Red Eléctrica de España, [www.esios.ree.es](https://www.esios.ree.es)**;
[indicador 1001](https://www.esios.ree.es/es/analisis/1001) y archivo diario
[70 de ESIOS](https://api.esios.ree.es/archives/70/download_json?locale=es).
Usa `PCB` (Península, Baleares y Canarias), convertido de €/MWh a €/kWh;
la interfaz devuelve **hora de Madrid**. No usar para Ceuta o Melilla.
El indicador indica las 20:20 como hora habitual de publicación del día
siguiente; el código consulta si el archivo realmente existe y cachea
solo datos completos durante diez minutos.

Los costes estimados corresponden al término horario de energía: no son
el importe total de factura, no incluyen impuestos ni términos fijos y
dependen de la energía real que tome el aparato o el coche. Una potencia
fija en la configuración no implica que el cargador pueda mantenerla.
No se guardan búsquedas ni se transmiten a REE otros datos que la fecha.

## Arranque local

Descarga o clona este repositorio y abre una terminal en su carpeta.
Requiere Node.js 24 recomendado (22 como mínimo para el servidor).
No se necesita clave de ESIOS.

```bash
npm ci
npm test
npm run test:live
npm start
```

- MCP Streamable HTTP: `http://127.0.0.1:8787/mcp`.
- Estado: `http://127.0.0.1:8787/health`.
- Stdio: `node /ruta/absoluta/pvpc-mcp/src/stdio.mjs` (tras `npm ci`).
- Inspección opcional: `npx @modelcontextprotocol/inspector`, transporte Streamable HTTP.
- Si estás detrás de un proxy HTTP, Node 24 puede usar las variables de proxy con `NODE_USE_ENV_PROXY=1`.

## Instalación remota de uso personal

El repo público se puede clonar y ejecutar localmente sin usar la cuenta de
nadie. Si quieres acceder con el ordenador apagado, despliega tu propia copia
en [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/pricing/).
No requiere base de datos ni dominio propio. Comprueba que tu cuenta usa
**Workers Free** si no quieres contratar nada.

El Worker requiere un secreto privado (64 caracteres hexadecimales). Bloquea
las consultas mientras no haya un secreto válido y rechaza accesos sin clave.
La URL no es un secreto ni sustituye la clave. No la pongas en la URL o en Git.

```bash
npx wrangler login
npm run deploy:worker -- --dry-run --outdir dist
npm run deploy:worker
openssl rand -hex 32  # Genera la clave; guárdala en un gestor de contraseñas.
npx wrangler secret put PVPC_MCP_TOKEN  # Pega la clave en el diálogo de Wrangler.
```

La URL MCP es la que devuelve Wrangler, añadiendo `/mcp`. El cliente debe
enviar `Authorization: Bearer <clave>`. Antes de configurar el cliente,
verifica que `/health` devuelve 401 sin clave y 200 con ella. Guarda la clave
solo en tu entorno o cliente local. Este método no implementa OAuth ni pretende
ser compatible con conectores web que no permitan enviar tu clave.

Para invitar a otra persona al mismo Worker, configura un segundo secreto
`PVPC_MCP_GUEST_TOKEN` con otro valor de 64 caracteres hexadecimales. Puede
consultar las mismas herramientas de solo lectura y comparte la cuota del
Worker. Borrar ese secreto en producción revoca ese acceso sin rotar el tuyo.
Envía el valor en privado por un gestor de contraseñas, no en la URL o el chat
del agente. El Worker seguirá cerrado si falta el secreto principal.

### Acceso anónimo opcional
Si quieres que cualquiera que reciba la URL pueda consultar el PVPC, crea la
variable de ejecución de texto `PVPC_MCP_PUBLIC_MODE=true` en producción.
No publiques credenciales ni datos domésticos. En ese modo el Worker limita
las peticiones por IP y ubicación de Cloudflare; la cuota diaria de la cuenta
sigue aplicándose. Si el limitador no está disponible, falla cerrado.
Eliminar esa variable vuelve a exigir clave.

## Conexión en cada asistente

- **[Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers)**:
  en modo local, registra `node` como comando y la ruta absoluta de
  `src/stdio.mjs` como único argumento. La conexión remota web/móvil con
  el Worker protegido no está verificada; no quites la protección para usarlo.
  **[Claude Code](https://code.claude.com/docs/en/mcp)**: también vale stdio,
  `claude mcp add pvpc -- node /ruta/absoluta/pvpc-mcp/src/stdio.mjs`.
- **[Gemini CLI](https://geminicli.com/docs/tools/mcp-server/)**:
  en `~/.gemini/settings.json`, añadir
  `{"mcpServers":{"pvpc":{"httpUrl":"https://TU_ENDPOINT/mcp","headers":{"Authorization":"Bearer TU_CLAVE"}}}}`
  (solo en el archivo de usuario, nunca en un repo)
  o usar `command: "node"` y `args: ["/ruta/absoluta/pvpc-mcp/src/stdio.mjs"]`.
  La ayuda de [Gemini web](https://support.google.com/gemini/answer/17209137?hl=en-es)
  limita sus conectores personalizados a EE. UU.; no contar con esa opción en España.
- **[ChatGPT web](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)**:
  OpenAI documenta la conexión directa de MCP personalizados para Business y
  Enterprise/Edu; no asumir que aparece en Plus. En
  **[Codex](https://developers.openai.com/codex/mcp/)** se puede añadir el
  servidor con `codex mcp add pvpc -- node /ruta/absoluta/pvpc-mcp/src/stdio.mjs`.
  También es compatible a nivel de transporte con
  la [API de OpenAI](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)
  si se usa una URL remota y una cuenta de API; no va incluida por
  instalar el servidor ni equivale a ChatGPT Plus.

Preguntas sugeridas:
- «¿Cuál es la hora más barata de hoy? ¿Y de lo que queda del día?».
- «La lavadora y la secadora son cinco horas seguidas. ¿Cuándo las pongo?».
- «Necesito 20 kWh de red a 3,7 kW y estar listo a las 8:00. ¿Cuándo empiezo?».

## Licencia

El código se distribuye bajo [MIT](LICENSE). Los datos oficiales se atribuyen a
Red Eléctrica de España según las condiciones de ESIOS.
