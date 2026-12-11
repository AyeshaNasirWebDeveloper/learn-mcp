// The one shape of request function the test helpers share, so the same code
// runs inside the Workers test runtime and from a plain Node live check.
export type Http = (path: string, init?: RequestInit) => Promise<Response>;
