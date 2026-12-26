# Connect Android

Follow the [Android build guide](../android/README.md#build-and-test). Install the debug APK on your test phone.

1. Connect the phone to the private network that can reach your host.
2. Enter the same HTTPS address you use for the web app. On the phone, `localhost` points to the phone itself.
3. Choose how to sign in:
   - Enter `CONTROL_TOKEN` for a **primary session**. This can manage Spotify extensions and the temporary desktop viewer.
   - Scan the QR code from the computer for a **paired session**. This is playback-only and can be revoked from the primary session.
4. Start playback. Spotify stays signed in on the host.

If the browser works but the phone cannot connect, check that Android trusts the endpoint’s certificate and can resolve its hostname.

[Marketplace](marketplace.md) · [All guides](README.md)
