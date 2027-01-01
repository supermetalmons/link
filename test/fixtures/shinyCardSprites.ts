import {
  environment,
  spritesReady,
  spriteForKey,
} from "./shinyCardEnvironment";

await spritesReady;
export function getSpriteByKey(key: string) {
  environment.spriteRequests.push(key);
  return spriteForKey(key);
}
