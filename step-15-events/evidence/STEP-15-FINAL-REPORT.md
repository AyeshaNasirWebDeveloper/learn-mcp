# Step 15 — MCP Events Extension
## Final Live Testing, Evidence & Defence Report

**Project:** Panaversity Learn MCP  
**Step:** 15 — Events Extension  
**Worker:** `learn-mcp-step-15`  
**MCP Endpoint:** https://learn-mcp-step-15.rainbowdreamstoon.workers.dev/mcp  
**Date:** December 4, 2026

---

## 1. Implementation Summary

Step 15 implements an event-driven architecture using a transactional outbox, Cloudflare Queues, event subscriptions, webhook delivery, and event polling.

### Main features

- Transactional event creation.
- `order.created` event.
- `sales.threshold_reached` event.
- Transactional outbox pattern.
- Queue-based asynchronous event processing.
- Atomic event claiming.
- Duplicate-delivery protection.
- Retry and dead-letter queue handling.
- Tenant-scoped event subscriptions.
- HTTPS webhook delivery.
- Standard Webhooks HMAC-SHA256 signatures.
- Opaque event polling cursor.
- `list_recent_events` fallback for MCP clients without native Events support.

## 2. Live Environment

Two separate company contexts were tested.

| Configuration | Alpha Traders | Beta Retail |
|---|---|---|
| MCP Client | Claude | ChatGPT |
| Organization ID | `BhihNAQrKhEUVjpklfQodFwszkV7Z8GZ` | `TmAsKmPIsIEUcxrD2Go8gHevygrBewYy` |
| Database tier | Shared | Dedicated |
| Database | `neondb` | `stockroom_enterprise` |
| Customer ID | 124 | 106 |
| Product ID | 172 | 148 |
| Unit price | PKR 100 | PKR 100 |

### Tenant routing

- Alpha resolves through the shared database default.
- Beta resolves through the D1 tenant mapping and `HYPERDRIVE_ENTERPRISE`.
- Both mappings were verified through the Worker's actual tenant-routing path.

## 3. Live Order Creation Evidence

Exactly three committed orders were found across the two companies.

### Alpha Traders — Claude

| Field | Verified value |
|---|---|
| Order ID | `WEB-20261204-A10F91C1` |
| Customer ID | 124 |
| Product ID | 172 |
| Quantity | 1 |
| Unit price | PKR 100 |
| Total | PKR 100 |

### Beta Retail — ChatGPT

**Order 1**

| Field | Verified value |
|---|---|
| Order ID | `WEB-20261204-BBE3BFF7` |
| Customer ID | 106 |
| Product ID | 148 |
| Quantity | 1 |
| Unit price | PKR 100 |
| Total | PKR 100 |

**Order 2**

| Field | Verified value |
|---|---|
| Order ID | `WEB-20261204-222DCB36` |
| Customer ID | 106 |
| Product ID | 148 |
| Quantity | 1 |
| Unit price | PKR 100 |
| Total | PKR 100 |

All three orders and their order items were independently verified through read-only database queries.

## 4. Transactional Event Verification

Each order has exactly one matching `order.created` event.

| Company | Order ID | Event ID |
|---|---|---|
| Alpha | `WEB-20261204-A10F91C1` | `f6e6cec0-3be4-431c-9b64-78fded36b299` |
| Beta | `WEB-20261204-BBE3BFF7` | `25907aa9-e918-4b23-bbfb-1ca04b3e2d9b` |
| Beta | `WEB-20261204-222DCB36` | `ba61b3bb-a2ca-480b-a152-e228c5321c27` |

### Event delivery results

- All three events have status `published`.
- All three were published on their first attempt.
- Each event's `payload.order_id` matches the stored order.
- Events and orders belong to the same organization and database.
- No delivery retries or failures were needed.

### Alpha event timestamp

`2026-12-04T17:37:08Z`

### Beta event timestamps

- `2026-12-04T17:36:16.676Z`
- `2026-12-04T17:36:11.146Z`

## 5. Tenant Isolation Verification

Both company contexts were tested independently.

Confirmed:

- Alpha cannot read Beta's orders or events.
- Beta cannot read Alpha's orders or events.
- All three orders contain their correct organization IDs.
- All three events contain their correct organization IDs.
- Cross-tenant database probes returned empty results.

**Result:** Tenant isolation passed in the tested scenarios.

## 6. Native MCP Events Compatibility

The tested Claude and ChatGPT MCP clients did not expose native MCP Events methods such as:

- `events/list`
- `events/poll`

The supported custom fallback was used:

`list_recent_events`

Event retrieval succeeded in both clients.

This is a client capability limitation, not evidence that the server's event infrastructure failed.

## 7. Additional Findings and Limitations

### Beta's second order

Two Beta orders appeared even though ChatGPT reported one `create_order` call.

Investigation confirmed:

- Both orders are valid committed records.
- Both have quantity 1.
- Both have their own matching published events.
- Their creation timestamps are approximately five seconds apart.

The most likely explanation is a second `create_order` invocation during testing. However, the exact origin could not be proven.

No order was deleted or modified.

### Actor attribution

The current order and event records do not persist:

- Creating user ID.
- Request ID.
- Client identity.
- Source application.

Historical Worker logs were unavailable through the installed Wrangler tooling.

Therefore, the exact creator of Beta's second order remains unknown.

### Event response visibility

The database stores the correct event payload, including the order relationship. However, the `list_recent_events` tool response does not expose the complete payload.

The direct order-to-event relationship was confirmed through read-only database inspection.

### Sales threshold event

The default sales threshold is PKR 100,000.

All test orders were PKR 100, so no `sales.threshold_reached` event was expected or observed.

This event type was not independently live-triggered during this test.

## 8. Test Results Summary

| Test | Result |
|---|---|
| MCP authentication | Passed |
| MCP initialization/tool execution | Passed |
| Company context | Passed |
| Customer/product lookup | Passed |
| Shared tenant routing | Passed |
| Dedicated tenant routing | Passed |
| Order creation | Passed |
| Order item quantity verification | Passed |
| Transactional outbox relationship | Passed |
| `order.created` event generation | Passed |
| Queue event publishing | Passed |
| `list_recent_events` fallback | Passed |
| Cross-tenant isolation | Passed |
| Native Events client support | Not exposed |
| Actor attribution | Not available |
| Sales threshold event live test | Not performed |

## 9. Reflection

Step 15 helped me understand how an event-driven architecture works with MCP applications.

The most important concept I learned was the transactional outbox pattern. Instead of creating an order and publishing an event as two unrelated operations, the event is stored in the same database transaction as the order.

This prevents the application from committing an order while silently losing its corresponding event.

I also learned how Cloudflare Queues can process events asynchronously, how atomic claiming and retries improve reliability, and how tenant-scoped subscriptions protect company data.

The live tests were especially useful because they involved two different MCP clients and two different tenant database configurations.

I encountered a tenant-routing issue caused by an empty D1 routing table. I investigated and restored the dedicated tenant mapping through the project's supported provisioning workflow.

Another important lesson was that a successful tool response alone is not enough to prove an event-driven workflow. I independently checked the stored orders, order items, event payloads, publishing status, and tenant isolation.

The Beta duplicate-order finding also highlighted the importance of idempotency and request-level observability.

Overall, this step improved my understanding of transactional consistency, asynchronous processing, event delivery, and multi-tenant security.

## 10. Defence / Viva Questions

**Q1. What is an event?**

An event is a record describing something that has already happened in a system, such as an order being created.

**Q2. What is the transactional outbox pattern?**

It stores the business operation and its corresponding event in the same database transaction. This helps prevent missing events when a business operation succeeds.

**Q3. Why not publish directly to a queue inside the database transaction?**

A database transaction cannot atomically commit a database change and an external queue operation. The outbox provides a reliable bridge between them.

**Q4. What happens if queue delivery fails?**

The event remains pending in the outbox and can be retried by the publishing workflow.

**Q5. What is idempotency?**

Idempotency prevents repeated processing of the same logical operation from creating unintended duplicate effects.

**Q6. What is a dead-letter queue?**

It holds messages that cannot be successfully processed after the configured retry policy.

**Q7. How are duplicate event deliveries handled?**

The consumer uses atomic claiming and event-processing safeguards to prevent duplicate processing.

**Q8. How does tenant isolation work?**

The application resolves the authenticated organization to its correct database context and uses tenant-scoped queries and PostgreSQL Row-Level Security.

**Q9. What is the purpose of `list_recent_events`?**

It provides an alternative way for MCP clients to retrieve recent events when native MCP Events functionality is unavailable.

**Q10. What is the difference between an event and a webhook?**

An event represents something that happened. A webhook is a mechanism for delivering that event to an external HTTP endpoint.

**Q11. Why use HMAC signatures for webhooks?**

They allow the receiver to verify that the webhook payload was signed using the expected secret and was not modified in transit.

**Q12. What was the most important live-testing issue?**

The D1 tenant-routing table was empty. I restored the dedicated tenant mapping and verified both shared and dedicated database routing.

**Q13. How did you verify the event actually belonged to the order?**

I inspected the stored event payload and confirmed that `payload.order_id` matched the corresponding order ID, with the same organization and database.

**Q14. Why did Beta have two orders?**

Two separate committed orders existed. A second create-order invocation is the likely explanation, but the exact originating client or user could not be established because request and actor metadata were not persisted.

**Q15. Was the sales threshold event tested?**

Not in the live order test. The configured threshold was PKR 100,000, while each test order was only PKR 100.

## 11. Final Assessment

The Step 15 live tests provide evidence for:

- Transactional order/event creation.
- Asynchronous event publishing.
- Event retrieval through the custom fallback.
- Shared and dedicated tenant routing.
- Tenant isolation.

The following remain documented limitations:

- Native Events methods were not exposed by the tested clients.
- Actor/request attribution is not persisted.
- The origin of Beta's second order is unknown.
- The sales threshold event was not independently triggered in the live test.

**Final conclusion:** The tested Step 15 order-created event workflow and tenant-isolation scenarios passed. The remaining limitations should be considered separately against the official Step 15 acceptance requirements before declaring the entire milestone complete.

---

## 12. Suggested Evidence Screenshots

Save screenshots inside the existing evidence folders.

### Claude — Alpha Traders

- `authentication & initialization.png`
- `available-tools.png`
- `company-context.png`
- `order-created.png`
- `list-orders-verification.png`
- `order-created-event.png`

### ChatGPT — Beta Retail

- `authentication & Initialization.png`
- `available-tools.png`
- `company-context.png`
- `order-created.png`
- `list-orders-verification.png`
- `events-verification.png`

### Shared evidence

- `tenant-routing.png`
- `cross-tenant-isolation-1.png`
- `cross-tenant-isolation-2.png`
- `database-order-event-verification.png`
- `final-test-summary-1.png`
- `final-test-summary-2.png`
