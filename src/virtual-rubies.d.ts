// Served by scripts/rubies-vite.ts: the Rubies in rubies/versions.toml, in
// file order, with only what the page needs.
declare module "virtual:strata/rubies" {
  const rubies: import("./rubies").WelcomeRuby[];
  export default rubies;
}
