// Entry point of the PlanStatus widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { PlanStatus } from "./PlanStatus";

mountWidget("Stockroom PlanStatus", PlanStatus);
