// spec-M35 web entry — mounts the app; the only script on the page (CSP `script-src 'self'`, spec-R155).
import { render } from "preact";
import { Api } from "./api.js";
import { App } from "./app.js";

const root = document.getElementById("app");
if (root) render(<App api={new Api()} />, root);
