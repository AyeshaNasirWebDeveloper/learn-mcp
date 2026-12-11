// Entry point of the purchase-order card (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { PurchaseOrderCard } from "./PurchaseOrderCard";

mountWidget("Stockroom Inventory purchase order", PurchaseOrderCard);
