// Entry point of the KPI dashboard (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { KpiDashboard } from "./KpiDashboard";

mountWidget("Stockroom Inventory KPIs", KpiDashboard);
