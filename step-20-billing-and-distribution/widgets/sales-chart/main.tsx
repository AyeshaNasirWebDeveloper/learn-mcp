// Entry point of the SalesChart widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { SalesChart } from "./SalesChart";

mountWidget("Stockroom SalesChart", SalesChart);
