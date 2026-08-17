# Mobile Integration — eSewa & Khalti

The governing rule for every mobile flow: **the app never holds a secret and never decides that a payment succeeded.** The app asks your server to start a payment, shows whatever UI the SDK provides, and then tells your server "I think it's done" — at which point your server verifies independently. An attacker with a rooted device can fake any callback the SDK produces.

Contents: [Khalti SDKs](#khalti-mobile-sdks) · [eSewa Intent](#esewa-intent-deeplink) · [React Native / WebView](#react-native--webview-pattern) · [Deep-link returns](#handling-the-return-in-a-mobile-app)

---

## Khalti mobile SDKs

Official SDKs for Android, Flutter and iOS. All three consume a `pidx` that **your server** obtained from `POST /epayment/initiate/` — see `references/khalti.md`. The SDK renders a webview-backed payment page and reports the result.

Flow: app → your API (`create payment` with an order ID) → server initiates → server returns `pidx` → app passes `pidx` + **public** key to the SDK → user pays → SDK callback → app calls your API to confirm → **server calls lookup** → server responds with the authoritative result.

### Flutter — `khalti_checkout_flutter`

```dart
final payConfig = KhaltiPayConfig(
  publicKey: '<live_public_key>',
  pidx: pidx,                    // from your server
  environment: Environment.test, // or Environment.prod
);

khalti = Khalti.init(
  enableDebugging: true,
  payConfig: payConfig,
  onPaymentResult: (paymentResult, khalti) {
    // Tell your server; do not unlock anything here.
    confirmWithBackend(paymentResult.payload?.pidx);
  },
  onMessage: (khalti, {description, statusCode, event, needsPaymentConfirmation}) async {
    if (needsPaymentConfirmation == true) await khalti.verify();
  },
  onReturn: () => debugPrint('Redirected to return_url'),
);
```

Initialise inside `initState` of a `StatefulWidget`. Launch with `khalti.open(context)`; close with `khalti.close(context)` — the SDK does not dismiss itself. Supported on Android and iOS only (no Flutter web/desktop). No platform configuration is required for either.

Since `1.0.0-dev.5` you no longer pass `return_url` in `KhaltiPayConfig`; the SDK fetches it.

### Android — `com.khalti:checkout-android`

```gradle
implementation "com.khalti:checkout-android:$latest_version"

android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_1_8
    targetCompatibility JavaVersion.VERSION_1_8
  }
}
```

```kotlin
val khalti = Khalti.init(
    context,                       // must be able to start an Activity
    KhaltiPayConfig(
        publicKey = "<public_key>",
        pidx = "<pidx>",
        environment = Environment.TEST
    ),
    onPaymentResult = { result, khalti -> confirmWithBackend(result.payload.pidx) },
    onMessage = { payload, khalti ->
        if (payload.needsPaymentConfirmation) khalti.verify()
    },
    onReturn = { khalti -> /* optional */ }
)
khalti.open()
```

Requires Android 5.0+ and AndroidX. `PaymentPayload` carries `pidx`, `totalAmount`, `status`, `transactionId`, `fee`, `refunded`, `purchaseOrderId`, `purchaseOrderName`, `extraMerchantParams`.

`onMessage` is **not** an error channel by itself — inspect `OnMessageEvent` (`KPGDisposed`, `ReturnUrlLoadFailure`, `NetworkFailure`, `PaymentLookUpFailure`, `Unknown`). When `needsPaymentConfirmation` is true, call `khalti.verify()`, and regardless, have the server do its own lookup.

### Hybrid frameworks

No official SDK for React Native, Ionic, Capacitor or .NET MAUI. Use the WebView pattern below.

## eSewa Intent (deeplink)

The Android, iOS and Flutter ePay SDKs are **deprecated**. Current mobile approach is Intent: your server books a payment, receives a deeplink, and the app opens it. The eSewa app handles authentication and MPIN entry.

Full API in `references/esewa.md`. Shape:

1. Server signs `product_code=INTENT,amount=<amt>,transaction_uuid=<uuid>` and POSTs to `/api/client/intent/payment/book`.
2. Server stores `booking_id` and `correlation_id`, returns `deeplink` to the app.
3. App opens the deeplink (`url_launcher` on Flutter, `Linking.openURL` on RN, `Intent` on native). If it fails to resolve, the eSewa app isn't installed — fall back to the ePay web form in a browser or WebView.
4. eSewa POSTs a signed callback to your `callback_url` and redirects the user to `redirect_url`.
5. Server confirms with `/api/client/intent/payment/status` before fulfilling.

Because Intent's callback is server-to-server, it survives the user killing the app mid-payment — but it can still be missed, so reconcile with the status API.

## React Native / WebView pattern

Works for both gateways.

**Khalti:** load `payment_url` in the WebView. Watch navigation for your `return_url`, extract `pidx`, close the WebView, hand `pidx` to your server.

**eSewa:** you can't POST a form directly into a WebView, so serve a tiny auto-submitting HTML page from your own server containing the signed fields, and point the WebView at that. eSewa then redirects to your `success_url`/`failure_url`, which you intercept the same way.

```jsx
<WebView
  source={{ uri: paymentUrl }}          // Khalti payment_url, or your bridge page for eSewa
  onNavigationStateChange={(navState) => {
    if (navState.url.startsWith(RETURN_URL_PREFIX)) {
      setVisible(false);
      // Khalti: pull ?pidx=...   eSewa: pull ?data=<base64>
      confirmWithBackend(extractReference(navState.url));
    }
  }}
/>
```

Requirements that trip people up: `javaScriptEnabled` and `domStorageEnabled` must be on; on iOS allow `originWhitelist={['*']}` so the gateway's own redirects aren't blocked; on Android enable third-party cookies if the gateway's session drops mid-flow.

Never parse a success flag out of the intercepted URL and act on it. Extract the identifier only.

## Handling the return in a mobile app

Register a custom scheme or App Link/Universal Link (e.g. `myapp://payment/return`) and use it as `return_url` / `redirect_url`, so the gateway hands control back to the app rather than stranding the user in a browser tab.

Two hard requirements:

- The `return_url` given to Khalti's `initiate` must be **identical** to the one configured in the SDK, or the SDK never fires its return callback.
- A custom scheme is not fetchable by the gateway's servers. Where a *server-to-server* callback is required (eSewa Intent's `callback_url`), that must be an ordinary HTTPS URL pointing at your backend. Only the user-facing redirect uses the app scheme.

And the point worth repeating: when the app reports back, your server calls lookup / status-check before it changes a single row. The app's word is a notification, not an authorisation.
