-- Failed-attempt counters for the credentials that are the last barrier in front of money and accounts.
--
-- Before this table, `assertPin` (the four-to-six digit transaction PIN that authorises every transfer, cash-out and
-- USSD payment) and `completeTwoFactor` counted nothing at all, so each could be guessed without limit; the only
-- throttles were in-memory, keyed on a client address the caller could choose, and one of them emptied itself once it
-- held 50,000 keys. Counting in the database means a restart, a second instance and a key-flood all leave the count
-- standing.
CREATE TABLE IF NOT EXISTS auth_attempts (
  -- What is being guessed: 'pin', 'two_factor', 'login'.
  scope TEXT NOT NULL,
  -- Who it belongs to: the account id wherever one is known, so varying the spelling of an identifier cannot
  -- start a fresh count.
  subject TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  first_failure_at TEXT NOT NULL,
  last_failure_at TEXT NOT NULL,
  -- Set while the subject is locked out; cleared by a success or by the window elapsing.
  locked_until TEXT,
  PRIMARY KEY (scope, subject)
);

-- The sweep that drops counters nobody is watching any more reads this.
CREATE INDEX IF NOT EXISTS auth_attempts_last ON auth_attempts (last_failure_at);
