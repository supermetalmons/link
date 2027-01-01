import { useSyncExternalStore } from "react";
import { inventory } from "../services/availableMaterials";

export const useAvailableMaterials = () =>
  useSyncExternalStore(inventory.subscribe, inventory.read, inventory.read);
