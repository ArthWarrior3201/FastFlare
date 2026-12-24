// Things you may want to change in a later version. Edit, raise VERSION_CODE in
// mailapp/version.properties, and push: phones get it as an update of the same app.
window.CONFIG = {
  domain: 'fastflare.org',

  // How new people get an account:
  //   'waitlist' - they ask for an account and wait for approval (POST /api/waitlist)
  //   'open'     - accounts work straight away (same form, wording changes, same endpoint below)
  //   'closed'   - no sign-up button at all
  // With 'waitlist', if the server starts approving instantly, the app opens the inbox
  // right after sign-up, so versions already installed keep working too.
  signup: 'waitlist',
  signupPath: '/api/waitlist'

  // There is no setting for the mail relay (Resend or any other): the app only talks to
  // mail.fastflare.org, so changing the relay in the server's .env needs no app update.
};
