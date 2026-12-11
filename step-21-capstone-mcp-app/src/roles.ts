// The two roles of Stockroom Inventory. Kept in its own file with no Worker
// types, so the browser widgets can import the schemas without pulling in D1.
// Better Auth stores "admin" and "member"; the product shows them as Manager and Staff.
export type Role = "admin" | "member";

/** The display name of a stored role. */
export function roleLabel(role: Role): "Manager" | "Staff" {
  return role === "admin" ? "Manager" : "Staff";
}
