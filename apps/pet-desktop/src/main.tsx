import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import SettingsApp from "./SettingsApp";
import "./styles.css";

const isSettings = new URLSearchParams(window.location.search).get("window") === "settings";

createRoot(document.getElementById("root")!).render(
  <StrictMode>{isSettings ? <SettingsApp /> : <App />}</StrictMode>
);
