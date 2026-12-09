// Entry point of the OrdersTable widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { OrdersTable } from "./OrdersTable";

mountWidget("Stockroom OrdersTable", OrdersTable);
