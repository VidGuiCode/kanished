import "./app.css";
import { startRouter } from "./router";
import { installImeGuard } from "./ui/ime";

installImeGuard(window);
const app = document.getElementById("app");
if (app !== null) {
  startRouter(app);
}
