import "./app.css";
import { startMyBoards } from "./device/my-boards";
import { startRouter } from "./router";
import { installImeGuard } from "./ui/ime";
import { canEncrypt } from "./views/error-page";

installImeGuard(window);
const app = document.getElementById("app");
if (app !== null) {
  startRouter(app);
  if (canEncrypt()) startMyBoards();
}
