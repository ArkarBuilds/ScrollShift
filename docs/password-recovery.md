# Password recovery (operator procedure)

There is no self-service reset in the initial tester release. An operator with access to the
backend's environment (in particular `DATABASE_URL`) resets passwords by hand.

1. Confirm the request really comes from the account owner, using a contact you already have for
   that tester. Do not act on a request from an unknown address.
2. From the `backend` directory, in an interactive terminal pointed at the right database:

   ```
   npm run reset-password -- tester@example.com
   ```

3. Check the email and user id shown, then type a new password twice (8 to 128 characters).
   Nothing is echoed. Use a random one for each reset.
4. Give the new password to the tester over a private channel, not the one used to ask for
   the reset if you doubt it. There is no in-app password change, so this stays
   their password until another reset. Never put it in a ticket, chat log or command line.

The reset revokes every dashboard, extension and VS Code token for the account, so the tester must
sign in again and reconnect the extension and companion. Accounts that only use Google sign-in have
no password and are refused. A pairing code created just before the reset stays usable until it
expires; if the account may be compromised, restart the backend to discard outstanding codes.
