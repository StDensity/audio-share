import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ControlStore } from "./store/ControlStore";
import "./balanced.css";
import "./detail.css";

const store = new ControlStore();
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<App store={store} />);
}
