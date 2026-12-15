Paste docs/email-templates/reset-password.html into Supabase: Authentication > Emails > Templates > Reset Password (body).
Paste the single line in docs/email-templates/reset-password.subject.txt into that template's Subject field.
Deploy the site first so https://brokersplatform.shop/email/logo.png is a real PNG (source file: client/public/email/logo.png). The www host redirects, and mail apps often will not follow that.
Keep the "10 minutes" and "عشر دقائق" lines equal to the OTP expiry set in Supabase Authentication.
Open docs/email-templates/preview.html in a browser to review the layout; it is not part of the app.
