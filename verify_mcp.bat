cd D:\learn-mcp\step-17-testing-and-observability
echo Endpoint: https://learn-mcp-step-17.echomcp.workers.dev
curl -s -X POST -H "Content-Type: application/json" -d '{"jsonrpc":"2024-11-05","method":"initialize","params":{"capabilities":{}}}' https://learn-mcp-step-17.echomcp.workers.dev/mcp