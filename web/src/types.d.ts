// esbuild bundles the imported CSS; TypeScript only needs to know the module exists.
declare module "*.css";

// A credential of the password manager; only some browsers have it, and TypeScript's DOM library lacks it.
interface Window {
  PasswordCredential?: new (data: { id: string; password: string }) => Credential;
}
