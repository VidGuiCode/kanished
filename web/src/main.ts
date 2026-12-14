import "./app.css";
import { startRouter } from "./router";

const app = document.getElementById("app");
if (app !== null) {
  startRouter(app);
}
