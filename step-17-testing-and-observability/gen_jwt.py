import base64, hmac, hashlib, json

SECRET = b'E0cWWJeZpMde3nrAFwDGAkru1V-Zl77dYW3HUnDumw0'

def b64url(obj):
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode()

header = b64url({'alg': 'HS256', 'typ': 'JWT'})
payload = b64url({
    'sub': 'test-user-123',
    'org_id': 'test-org-123',
    'aud': 'https://evil-domain.com/mcp',  # WRONG audience
    'iss': 'https://learn-mcp-step-17.echomcp.workers.dev/api/auth',
    'exp': 9999999999,
    'iat': 9999999999,
})
sig_bytes = hmac.new(SECRET, f'{header}.{payload}'.encode(), hashlib.sha256).digest()
sig = base64.urlsafe_b64encode(sig_bytes).decode().replace('=', '').replace('+', '-').replace('/', '_')
jwt = f'{header}.{payload}.{sig}'
print(jwt)