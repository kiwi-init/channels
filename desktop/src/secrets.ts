export interface SecretItem {
  service: string;
  name: string;
}

export interface Secrets {
  get(item: SecretItem): Promise<string | null>;
  set(item: SecretItem & { value: string }): Promise<void>;
  delete(item: SecretItem): Promise<boolean>;
}

export type LibsecretLookup = (application: string) => string | null | Promise<string | null>;

export interface KeyDeps {
  secrets: Secrets;
  libsecret: LibsecretLookup;
  unsetenv(name: string): void;
}
