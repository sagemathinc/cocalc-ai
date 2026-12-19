/*
1. check that the password reset id is valid still; throw error if not
2. check that the password is valid; throw error if not
3. invalidate password reset id by writing that it is used to the database
4. refuse if the account has been banned since the reset was issued
5. write hash of new password to the database
6. Return account_id of user who just reset their password.
*/

import passwordStrength from "@cocalc/server/auth/password-strength";
import { redeemReset } from "@cocalc/server/auth/password-reset";
import {
  getClusterAccountById,
  setClusterAccountPasswordFromReset,
} from "@cocalc/server/inter-bay/accounts";
import { MIN_PASSWORD_LENGTH, MIN_PASSWORD_STRENGTH } from "@cocalc/util/auth";
import getStrategies from "@cocalc/database/settings/get-sso-strategies";
import { checkRequiredSSO } from "@cocalc/server/auth/sso/check-required-sso";

export default async function redeemPasswordReset(
  password: string,
  passwordResetId: string,
): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    // won't happen in practice because frontend UI prevents this...
    throw Error("password is too short");
  }
  const { score, help } = passwordStrength(password);
  if (score <= MIN_PASSWORD_STRENGTH) {
    throw Error(help ? help : "password is too weak");
  }

  const { account_id, email_address } = await redeemReset(passwordResetId);
  const requiredSso = checkRequiredSSO({
    email: email_address,
    strategies: await getStrategies(),
  });
  if (requiredSso != null) {
    throw Error(
      `Use ${requiredSso.display ?? requiredSso.name} single sign-on to access this account.`,
    );
  }
  // A reset link issued before the account was banned must not change its
  // password. (The link has been used up by redeemReset above.)
  const account = await getClusterAccountById(account_id);
  if (account?.banned) {
    throw Error("This account is banned, so its password cannot be reset.");
  }
  await setClusterAccountPasswordFromReset({
    account_id,
    email_address,
    password,
  });
  return account_id;
}
