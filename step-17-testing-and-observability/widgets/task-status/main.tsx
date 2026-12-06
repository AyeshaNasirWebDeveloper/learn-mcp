// Entry point of the TaskStatus widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { TaskStatus } from "./TaskStatus";

mountWidget("Stockroom TaskStatus", TaskStatus);
