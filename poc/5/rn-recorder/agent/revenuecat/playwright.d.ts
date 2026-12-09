// Ambient types so the purchase script typechecks without the playwright package installed.
// The live path imports the real package only after the approval record is present.

declare module "playwright" {
  export interface Locator {
    click(options?: { timeout?: number }): Promise<void>;
    allInnerTexts(): Promise<string[]>;
  }
  export interface BrowserPage {
    goto(url: string): Promise<unknown>;
    evaluate<T>(pageFunction: () => Promise<T> | T): Promise<T>;
    evaluate<T, A>(pageFunction: (arg: A) => Promise<T> | T, arg: A): Promise<T>;
    getByRole(role: "button", options?: { name?: string; exact?: boolean }): Locator;
    frames(): { url(): string }[];
    close(): Promise<void>;
  }
  export interface Browser {
    newPage(): Promise<BrowserPage>;
    close(): Promise<void>;
  }
  export const chromium: {
    launch(options: { headless: boolean }): Promise<Browser>;
  };
}
