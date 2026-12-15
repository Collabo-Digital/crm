# Retired merchant admin routes

Staff access belongs to the separate console under `platform/`. The merchant application
does not issue platform privileges on email verification, sign-in, organisation changes
or refresh. The global SuperAdminGuard rejects all old administrative actions even
with a previously issued privileged JWT. The only exception allows an existing
support session with its origin to exit. Exit also checks live sessions and returns
an ordinary merchant identity.

Before deploying this cutover, test the new private portal and an independently
held recovery device. Finish existing support sessions and remove the old email
allowlist after draining. Never use a merchant account as a platform recovery path.
