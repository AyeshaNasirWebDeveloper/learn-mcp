// Vite's ?raw imports: a file's text, used to compare code with SQL and config.
declare module "*?raw" {
  const text: string;
  export default text;
}
