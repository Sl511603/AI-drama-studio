import { registerThemePack } from "../registry";
import type { ThemePack } from "../types";

import { MONO_SKIN, MONO_SKIN_ID } from "./skin";

import "./mono.css";

const MONO_THEME_PACK: ThemePack = {
    id: MONO_SKIN_ID,
    name: MONO_SKIN.name,
    skin: MONO_SKIN,
};

registerThemePack(MONO_THEME_PACK);

export { MONO_SKIN, MONO_SKIN_ID };
