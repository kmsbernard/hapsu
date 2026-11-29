/**
 * Event catalog for the load generator, taken from the synthetic data generator
 * (poc/lib/generate/generate.py: OBJECTS, ACTIONS, KEY_POOL, STRING_VALUES, VIEWS, GEOS,
 * MOBILE_MODELS, OS_VERSIONS, APP_VERSIONS) so PoC 2 traffic has the same event names, property
 * keys and device mix as the PoC 1 tables. generate.py writes stored rows; the SDK envelopes
 * around these values come from the recorded fixtures under fixtures/ (see payloads.ts).
 * Keep in step with generate.py by hand: it is Python and not importable here.
 */

export const OBJECTS = [
  "product",
  "cart",
  "order",
  "checkout",
  "payment",
  "coupon",
  "wishlist",
  "search",
  "category",
  "banner",
  "notification",
  "push",
  "profile",
  "account",
  "subscription",
  "plan",
  "review",
  "rating",
  "share",
  "referral",
  "video",
  "article",
  "comment",
  "feed",
  "story",
  "chat",
  "message",
  "friend",
  "invite",
  "onboarding",
  "tutorial",
  "settings",
  "theme",
  "language",
  "location",
  "store",
  "delivery",
  "refund",
  "ticket",
  "survey",
] as const;

export const ACTIONS = ["viewed", "clicked", "added", "removed", "completed"] as const;

export const EVENT_NAMES: readonly string[] = OBJECTS.flatMap((o) =>
  ACTIONS.map((a) => `${o}_${a}`),
);

const SERVER_OBJECTS = new Set([
  "order",
  "payment",
  "subscription",
  "refund",
  "delivery",
  "plan",
  "account",
  "ticket",
]);
export const SERVER_EVENT_NAMES: readonly string[] = EVENT_NAMES.filter((n) =>
  SERVER_OBJECTS.has(n.split("_")[0] as string),
);

export type KeyType = "s" | "i" | "f" | "b" | "o";

export const KEY_POOL: readonly (readonly [string, KeyType])[] = [
  ["category", "s"],
  ["product_id", "s"],
  ["sku", "s"],
  ["list_name", "s"],
  ["currency", "s"],
  ["coupon", "s"],
  ["button_id", "s"],
  ["campaign", "s"],
  ["source", "s"],
  ["medium", "s"],
  ["search_term", "s"],
  ["sort_order", "s"],
  ["filter", "s"],
  ["tab", "s"],
  ["banner_id", "s"],
  ["plan", "s"],
  ["error_code", "s"],
  ["payment_method", "s"],
  ["referrer", "s"],
  ["position", "i"],
  ["quantity", "i"],
  ["item_count", "i"],
  ["duration_ms", "i"],
  ["page_number", "i"],
  ["results_count", "i"],
  ["retry_count", "i"],
  ["step", "i"],
  ["price", "f"],
  ["discount", "f"],
  ["rating", "f"],
  ["latency_s", "f"],
  ["is_first_order", "b"],
  ["logged_in", "b"],
  ["is_promo", "b"],
  ["push_enabled", "b"],
  ["item", "o"],
  ["experiment", "o"],
  ["payment", "o"],
];

export const CATEGORIES = [
  "electronics",
  "fashion",
  "beauty",
  "home",
  "sports",
  "books",
  "food",
  "toys",
] as const;

export const STRING_VALUES: Readonly<Record<string, readonly string[]>> = {
  list_name: [
    "home_feed",
    "search_results",
    "category_best",
    "recently_viewed",
    "홈 추천",
    "기획전",
  ],
  currency: ["KRW", "KRW", "KRW", "USD", "JPY"],
  coupon: ["WELCOME10", "SPRING5", "VIP20", "FREESHIP"],
  button_id: ["btn_buy", "btn_cart", "btn_share", "btn_like", "btn_close", "btn_more"],
  campaign: ["summer_sale", "black_friday", "app_install", "retargeting", "newsletter"],
  source: ["google", "facebook", "instagram", "naver", "kakao", "direct"],
  medium: ["cpc", "organic", "email", "push", "referral"],
  search_term: [
    "헤드폰",
    "running shoes",
    "노트북",
    "skincare",
    "coffee",
    "레고",
    "tent",
    "monitor",
  ],
  sort_order: ["relevance", "price_asc", "price_desc", "newest", "popular"],
  filter: ["in_stock", "free_shipping", "on_sale", "rating_4_plus", "none"],
  tab: ["home", "search", "cart", "my", "feed"],
  plan: ["free", "plus", "pro", "team"],
  error_code: ["E_TIMEOUT", "E_NETWORK", "E_VALIDATION", "E_PAYMENT_DECLINED", "E_UNKNOWN"],
  payment_method: ["card", "kakaopay", "naverpay", "apple_pay", "bank_transfer"],
  referrer: ["push", "deeplink", "organic", "share", "email"],
};

export const VIEWS = [
  "Home",
  "Search",
  "SearchResults",
  "ProductDetail",
  "Cart",
  "Checkout",
  "OrderComplete",
  "MyPage",
  "Settings",
  "Login",
  "Wishlist",
  "Reviews",
  "Notifications",
  "Feed",
  "Profile",
  "Coupons",
] as const;

export const APP_VERSIONS: readonly (readonly [string, string])[] = [
  ["3.0.0", "300"],
  ["3.1.0", "310"],
  ["3.1.2", "312"],
  ["3.2.0", "320"],
  ["3.3.0", "330"],
];

/** [locale, timezone, carrier] */
export const GEOS: readonly (readonly [string, string, string])[] = [
  ["ko-KR", "Asia/Seoul", "SKT"],
  ["ko-KR", "Asia/Seoul", "KT"],
  ["ko-KR", "Asia/Seoul", "LG U+"],
  ["en-US", "America/Los_Angeles", "Verizon"],
  ["ja-JP", "Asia/Tokyo", "docomo"],
  ["en-SG", "Asia/Singapore", "Singtel"],
  ["zh-TW", "Asia/Taipei", "Chunghwa"],
];

export interface Device {
  readonly platform: "ios" | "android";
  readonly manufacturer: string;
  readonly model: string;
  readonly name: string;
  readonly osVersions: readonly string[];
  readonly screen: readonly [number, number, number];
}

export const DEVICES: readonly Device[] = [
  {
    platform: "ios",
    manufacturer: "Apple",
    model: "iPhone14,5",
    name: "iPhone 13",
    osVersions: ["16.7.8", "17.6", "18.1"],
    screen: [390, 844, 3],
  },
  {
    platform: "ios",
    manufacturer: "Apple",
    model: "iPhone16,1",
    name: "iPhone 15 Pro",
    osVersions: ["17.4.1", "18.1", "18.3"],
    screen: [393, 852, 3],
  },
  {
    platform: "android",
    manufacturer: "samsung",
    model: "SM-S921N",
    name: "Galaxy S24",
    osVersions: ["14", "15"],
    screen: [412, 915, 2.625],
  },
  {
    platform: "android",
    manufacturer: "Google",
    model: "Pixel 8",
    name: "Pixel 8",
    osVersions: ["14", "15"],
    screen: [412, 915, 2.625],
  },
];
