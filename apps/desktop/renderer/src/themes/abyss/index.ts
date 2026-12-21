import "../../styles/tokens.abyss.css";
import "./sky.css";
import { mountTheme } from "../runtime.js";
import { renderSky } from "./sky.js";

void mountTheme(renderSky);
