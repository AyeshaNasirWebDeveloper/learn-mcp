// Entry point of the Dashboard widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { Dashboard } from "./Dashboard";

mountWidget("Stockroom Dashboard", Dashboard);
