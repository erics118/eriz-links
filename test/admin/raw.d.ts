// vite's ?raw suffix, used to load page.html and app.js as strings so these
// tests need no node fs types
declare module "*?raw" {
  const content: string;
  export default content;
}
