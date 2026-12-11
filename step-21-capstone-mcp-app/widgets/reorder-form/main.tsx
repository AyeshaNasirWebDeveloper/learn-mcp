// Entry point of the reorder form (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { ReorderForm } from "./ReorderForm";

mountWidget("Stockroom Inventory reorder form", ReorderForm);
