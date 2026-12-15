# Add paper: check fields + email

**Intent:** Treasurer logs checks written without online receipts so they appear in All reimbursements already as Written, with payee contact and check metadata.

**Goals:** Form collects payable to, email, budget account, amounts, date paid, check number. Save creates a submission with `status = check_written`, `date_paid`, `check_number`, `check_amount` = sum of lines, and the entered email (no placeholder). Still listed with online reimbursements; detail page after save.

**Non-goals:** Auto-Delivered; sending email on create; receipt uploads; changing online submit flow.

**Approaches considered:** (1) Create as pending then edit on detail — status quo, extra clicks. (2) Create as Delivered — rejected; user chose Written. (3) Create as Written with date, check #, email on the form — **chosen**.

**Builder calls:** Check amount = line total. Date field maps to `date_paid`. Email required and validated. No delivery email on create.
