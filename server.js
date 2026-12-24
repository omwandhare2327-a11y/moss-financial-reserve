require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const User = require('./models/User');
const Transaction = require('./models/Transaction');
const Loan = require('./models/Loan');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Connect to MongoDB Atlas
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('MongoDB Atlas connected!'))
  .catch((err) => console.error('MongoDB connection error:', err.message));

// Middleware: Verify JWT + fetch latest role from MongoDB
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please log in first.' });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id).select('name email role upiId');
    if (!user) return res.status(401).json({ error: 'User no longer exists.' });

    req.user = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
      upiId: user.upiId || ''
    };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session.' });
  }
}

// Middleware: Admin-only lock
function requireAdmin(req, res, next) {
  if (req.user && req.user.role === 'admin') {
    return next();
  }
  return res.status(403).json({ error: 'Admin access required. Only the Admin can perform this action.' });
}

// Helper: Calculate months & 5% monthly compound interest
function computeCompoundInterest(principal, startDate) {
  if (!principal || principal <= 0 || !startDate) return { months: 0, interest: 0, payable: 0 };
  const msElapsed = Math.max(0, Date.now() - new Date(startDate).getTime());
  const daysElapsed = msElapsed / (1000 * 60 * 60 * 24);
  const months = Math.floor(daysElapsed / 30) + 1;
  const payable = principal * Math.pow(1.05, months);
  return {
    months,
    interest: Number((payable - principal).toFixed(2)),
    payable: Number(payable.toFixed(2))
  };
}

// Helper: Calculate member balances, pool total, pro-rata interest earned & due
function calculateStats(transactions, loans, allUsers = []) {
  const membersMap = {};

  for (const u of allUsers) {
    const uid = u._id.toString();
    membersMap[uid] = {
      userId: uid,
      name: u.name,
      email: u.email,
      role: u.role,
      totalSaved: 0,
      totalWithdrawn: 0,
      netBalance: 0,
      extraDebt: 0,
      monthsElapsed: 0,
      interestDue: 0,
      interestEarned: 0,
      totalPayable: 0
    };
  }

  const activeTx = transactions.filter((tx) => tx.status !== 'cancelled');
  const sorted = [...activeTx].sort((a, b) => new Date(a.date) - new Date(b.date));

  for (const tx of sorted) {
    const uid = tx.user._id.toString();
    if (!membersMap[uid]) {
      membersMap[uid] = {
        userId: uid,
        name: tx.user.name,
        email: tx.user.email,
        role: tx.user.role || 'member',
        totalSaved: 0,
        totalWithdrawn: 0,
        netBalance: 0,
        extraDebt: 0,
        monthsElapsed: 0,
        interestDue: 0,
        interestEarned: 0,
        totalPayable: 0
      };
    }

    const m = membersMap[uid];
    if (tx.type === 'deposit') {
      m.totalSaved += tx.amount;
      m.netBalance += tx.amount;
    } else {
      m.totalWithdrawn += tx.amount;
      m.netBalance -= tx.amount;
    }
  }

  // Apply pro-rata loans: move paid interest from borrower balance -> lender net balance
  const enrichedLoans = [];
  for (const loan of loans) {
    if (loan.status === 'cancelled') continue;

    const remainingExtra = Number(Math.max(0, loan.extraAmount - loan.extraRepaid).toFixed(2));
    const { months, interest } = computeCompoundInterest(loan.extraAmount, loan.borrowedAt);
    const unpaidInterest = Number(Math.max(0, interest - loan.interestPaid).toFixed(2));

    const bId = loan.borrower?._id ? loan.borrower._id.toString() : loan.borrower.toString();
    if (membersMap[bId]) {
      // Deduct paid interest from borrower's savings/net balance (it's a fee paid to lenders, not savings)
      const paidInt = Number((loan.interestPaid || 0).toFixed(2));
      membersMap[bId].totalSaved -= paidInt;
      membersMap[bId].netBalance -= paidInt;

      if (loan.status === 'active') {
        membersMap[bId].extraDebt += remainingExtra;
        membersMap[bId].interestDue += unpaidInterest;
        membersMap[bId].monthsElapsed = Math.max(membersMap[bId].monthsElapsed, months);
      }
    }

    for (const lender of loan.lenders || []) {
      const lId = lender.user?._id ? lender.user._id.toString() : lender.user.toString();
      if (membersMap[lId]) {
        const earned = Number((lender.interestReceived || 0).toFixed(2));
        membersMap[lId].interestEarned += earned;
        // Credit earned interest directly into lender's net balance
        membersMap[lId].netBalance += earned;
      }
    }

    enrichedLoans.push({
      _id: loan._id,
      borrowerName: loan.borrower?.name || 'Member',
      borrowerId: bId,
      ownAmountUsed: Number((loan.ownAmountUsed || 0).toFixed(2)),
      extraAmount: Number(loan.extraAmount.toFixed(2)),
      extraRepaid: Number(loan.extraRepaid.toFixed(2)),
      remainingExtra,
      totalInterestAccrued: interest,
      interestPaid: Number((loan.interestPaid || 0).toFixed(2)),
      unpaidInterest,
      monthsElapsed: months,
      lenders: (loan.lenders || []).map((l) => ({
        userId: l.user?._id ? l.user._id.toString() : l.user.toString(),
        name: l.name,
        amount: Number(l.amount.toFixed(2)),
        sharePercent: Number((l.share * 100).toFixed(2)),
        repaidPrincipal: Number((l.repaidPrincipal || 0).toFixed(2)),
        interestReceived: Number((l.interestReceived || 0).toFixed(2))
      })),
      borrowedAt: loan.borrowedAt,
      status: loan.status
    });
  }

  let groupSaved = 0;
  let groupWithdrawn = 0;
  let groupOverdraftPrincipal = 0;
  let groupInterestDue = 0;
  let groupTotalPayable = 0;

  const members = Object.values(membersMap).map((m) => {
    m.totalSaved = Number(m.totalSaved.toFixed(2));
    m.totalWithdrawn = Number(m.totalWithdrawn.toFixed(2));
    m.netBalance = Number(m.netBalance.toFixed(2));
    m.extraDebt = Number(m.extraDebt.toFixed(2));
    m.interestDue = Number(m.interestDue.toFixed(2));
    m.interestEarned = Number(m.interestEarned.toFixed(2));
    m.totalPayable = Number((m.extraDebt + m.interestDue).toFixed(2));

    groupSaved += m.totalSaved;
    groupWithdrawn += m.totalWithdrawn;
    groupOverdraftPrincipal += m.extraDebt;
    groupInterestDue += m.interestDue;
    groupTotalPayable += m.totalPayable;

    return m;
  });

  return {
    members,
    loans: enrichedLoans,
    totals: {
      groupSaved: Number(groupSaved.toFixed(2)),
      groupWithdrawn: Number(groupWithdrawn.toFixed(2)),
      groupPoolBalance: Number((groupSaved - groupWithdrawn).toFixed(2)),
      groupOverdraftPrincipal: Number(groupOverdraftPrincipal.toFixed(2)),
      groupInterestDue: Number(groupInterestDue.toFixed(2)),
      groupTotalPayable: Number(groupTotalPayable.toFixed(2))
    }
  };
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    app: 'Moss Financial Reserve is running!',
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
  });
});

// Public config for Deposit QR Code (reads from Render Environment Variables)
app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    upiId: process.env.RESERVE_UPI_ID || '',
    accountName: process.env.RESERVE_ACCOUNT_NAME || 'Moss Financial Reserve'
  });
});

// Sign Up (always forced as 'member')
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, upiId } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const existing = await User.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      password: hashedPassword,
      role: 'member',
      upiId: upiId ? upiId.toLowerCase().trim() : ''
    });

    const token = jwt.sign(
      { id: user._id, name: user.name, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role, upiId: user.upiId }
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not create account.' });
  }
});

// Login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = jwt.sign(
      { id: user._id, name: user.name, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role, upiId: user.upiId || '' }
    });
  } catch (err) {
    res.status(500).json({ error: 'Login failed.' });
  }
});

// Check current logged-in user
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});
// Update current logged-in user's UPI ID (for auto-matching bank alerts)
app.put('/api/auth/upi', requireAuth, async (req, res) => {
  try {
    const upiId = (req.body.upiId || '').toLowerCase().trim();
    if (upiId && !/^[a-z0-9.\-_]{2,}@[a-z]{2,}$/i.test(upiId)) {
      return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g., name@oksbi).' });
    }
    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: { upiId } },
      { new: true }
    ).select('name email role upiId');
    res.json({
      user: {
        id: user._id.toString(),
        name: user.name,
        email: user.email,
        role: user.role,
        upiId: user.upiId || ''
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not update UPI ID.' });
  }
});

// List all members (Admin only for selecting target member)
app.get('/api/members', requireAuth, requireAdmin, async (req, res) => {
  try {
    const users = await User.find().select('name email role upiId').sort({ name: 1 });
    res.json({ members: users });
  } catch (err) {
    res.status(500).json({ error: 'Could not load members.' });
  }
});

// Full dashboard (totals, standings, active loans, audit log)
app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const [transactions, loans, users] = await Promise.all([
      Transaction.find()
        .populate('user', 'name email role')
        .populate('cancelledBy', 'name email')
        .sort({ date: -1 }),
      Loan.find()
        .populate('borrower', 'name email')
        .populate('lenders.user', 'name email')
        .sort({ borrowedAt: -1 }),
      User.find().select('name email role')
    ]);

    const stats = calculateStats(transactions, loans, users);
    res.json({ ...stats, transactions });
  } catch (err) {
    res.status(500).json({ error: 'Could not load dashboard.' });
  }
});

// Add deposit or withdrawal (ADMIN ONLY)
app.post('/api/transactions', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type, amount, note, date, userId } = req.body;
    const numericAmount = Number(amount);

    if (!['deposit', 'withdraw'].includes(type)) {
      return res.status(400).json({ error: 'Type must be deposit or withdraw.' });
    }
    if (!numericAmount || numericAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be greater than 0.' });
    }

    const targetUserId = userId || req.user.id;
    const targetUser = await User.findById(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ error: 'Member not found.' });
    }

    const txDate = date ? new Date(date) : new Date();
    const [existingTx, existingLoans, allUsers] = await Promise.all([
      Transaction.find({ status: { $ne: 'cancelled' } }).populate('user', 'name email role'),
      Loan.find({ status: 'active' }),
      User.find().select('name email role')
    ]);

    const currentStats = calculateStats(existingTx, existingLoans, allUsers);
    const groupPoolBalance = currentStats.totals.groupPoolBalance;
    const borrowerStats = currentStats.members.find((m) => m.userId === targetUser._id.toString());
    const borrowerBalance = borrowerStats ? borrowerStats.netBalance : 0;

    let finalNote = note ? note.trim() : '';

    if (type === 'withdraw') {
      // 1. Strict Insufficient Funds check
      if (numericAmount > groupPoolBalance) {
        return res.status(400).json({
          code: 'INSUFFICIENT_FUNDS',
          error: `Insufficient Funds! Available group pool balance is ₹${groupPoolBalance.toFixed(2)}, but requested withdrawal is ₹${numericAmount.toFixed(2)}.`,
          availablePool: groupPoolBalance,
          requested: numericAmount
        });
      }

      // 2. Pro-Rata Extra Borrowing calculation
      const ownUsed = Number(Math.min(Math.max(0, borrowerBalance), numericAmount).toFixed(2));
      const extraNeeded = Number((numericAmount - ownUsed).toFixed(2));

      const tx = await Transaction.create({
        user: targetUser._id,
        type: 'withdraw',
        amount: numericAmount,
        note: finalNote || (extraNeeded > 0 ? `Own ₹${ownUsed} + Extra ₹${extraNeeded}` : 'Self withdrawal'),
        date: txDate,
        status: 'active',
        source: 'manual'
      });

      if (extraNeeded > 0) {
        const eligibleLenders = currentStats.members.filter(
          (m) => m.userId !== targetUser._id.toString() && m.netBalance > 0
        );
        const totalSurplus = eligibleLenders.reduce((sum, m) => sum + m.netBalance, 0);

        let allocatedSum = 0;
        const lenders = eligibleLenders.map((l, idx) => {
          const share = l.netBalance / totalSurplus;
          let amt = Number((extraNeeded * share).toFixed(2));
          if (idx === eligibleLenders.length - 1) {
            amt = Number((extraNeeded - allocatedSum).toFixed(2));
          }
          allocatedSum += amt;
          return {
            user: l.userId,
            name: l.name,
            amount: amt,
            share: Number((amt / extraNeeded).toFixed(6)),
            repaidPrincipal: 0,
            interestReceived: 0
          };
        }).filter((l) => l.amount > 0);

        await Loan.create({
          borrower: targetUser._id,
          transaction: tx._id,
          ownAmountUsed: ownUsed,
          extraAmount: extraNeeded,
          extraRepaid: 0,
          interestPaid: 0,
          lenders,
          borrowedAt: txDate,
          status: 'active'
        });

        const lenderSummary = lenders.map((l) => `${l.name}: ₹${l.amount} (${(l.share * 100).toFixed(1)}%)`).join(', ');
        if (!finalNote) {
          tx.note = `Own ₹${ownUsed} + Extra ₹${extraNeeded} [${lenderSummary}]`;
          await tx.save();
        }
      }

      const populated = await tx.populate('user', 'name email role');
      return res.status(201).json({ transaction: populated });
    }

    // DEPOSIT: Strict Waterfall Repayment (Priority 1: Extra Principal -> Priority 2: Ratio-wise Interest -> Priority 3: Own Money)
    const activeLoans = await Loan.find({ borrower: targetUser._id, status: 'active' }).sort({ borrowedAt: 1 });
    let remainingPayment = numericAmount;
    const repaymentNotes = [];

    for (const loan of activeLoans) {
      if (remainingPayment <= 0) break;

      const principalDue = Number(Math.max(0, loan.extraAmount - loan.extraRepaid).toFixed(2));
      if (principalDue > 0 && remainingPayment > 0) {
        const payPrincipal = Number(Math.min(remainingPayment, principalDue).toFixed(2));
        loan.extraRepaid = Number((loan.extraRepaid + payPrincipal).toFixed(2));
        remainingPayment = Number((remainingPayment - payPrincipal).toFixed(2));

        let distributed = 0;
        loan.lenders.forEach((lender, idx) => {
          let part = Number((payPrincipal * lender.share).toFixed(2));
          if (idx === loan.lenders.length - 1) part = Number((payPrincipal - distributed).toFixed(2));
          distributed += part;
          lender.repaidPrincipal = Number(((lender.repaidPrincipal || 0) + part).toFixed(2));
        });
        repaymentNotes.push(`Extra Principal ₹${payPrincipal}`);
      }

      const stillPrincipalDue = Number(Math.max(0, loan.extraAmount - loan.extraRepaid).toFixed(2));
      if (stillPrincipalDue === 0 && remainingPayment > 0) {
        const { interest } = computeCompoundInterest(loan.extraAmount, loan.borrowedAt);
        const interestDue = Number(Math.max(0, interest - loan.interestPaid).toFixed(2));

        if (interestDue > 0) {
          const payInterest = Number(Math.min(remainingPayment, interestDue).toFixed(2));
          loan.interestPaid = Number((loan.interestPaid + payInterest).toFixed(2));
          remainingPayment = Number((remainingPayment - payInterest).toFixed(2));

          let distributedInt = 0;
          loan.lenders.forEach((lender, idx) => {
            let part = Number((payInterest * lender.share).toFixed(2));
            if (idx === loan.lenders.length - 1) part = Number((payInterest - distributedInt).toFixed(2));
            distributedInt += part;
            lender.interestReceived = Number(((lender.interestReceived || 0) + part).toFixed(2));
          });
          repaymentNotes.push(`Interest ₹${payInterest}`);
        }

        const remainingIntAfter = Number(Math.max(0, interest - loan.interestPaid).toFixed(2));
        if (remainingIntAfter === 0) {
          loan.status = 'settled';
        }
      }

      await loan.save();
    }

    if (repaymentNotes.length > 0 && remainingPayment > 0) {
      repaymentNotes.push(`Own/Savings ₹${remainingPayment}`);
    }

    const tx = await Transaction.create({
      user: targetUser._id,
      type: 'deposit',
      amount: numericAmount,
      note: finalNote || (repaymentNotes.length ? `Repaid: ${repaymentNotes.join(', ')}` : 'Deposit'),
      date: txDate,
      status: 'active',
      source: 'manual'
    });

    const populated = await tx.populate('user', 'name email role');
    res.status(201).json({ transaction: populated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save transaction.' });
  }
});

// Automated Bank Email Alert Sync (called by Google Apps Script)
app.post('/api/sync/bank-email', async (req, res) => {
  try {
    const secret = req.headers['x-sync-secret'];
    if (!process.env.SYNC_SECRET || secret !== process.env.SYNC_SECRET) {
      return res.status(401).json({ error: 'Invalid sync secret.' });
    }

    const { amount, senderUpi, senderName, referenceId, emailDate } = req.body;
    const numericAmount = Number(amount);
    if (!numericAmount || numericAmount <= 0) {
      return res.status(400).json({ error: 'Invalid amount.' });
    }

    // Prevent duplicate entries if the same email is scanned twice
    const refTag = referenceId ? `[REF:${referenceId}]` : '';
    if (refTag) {
      const duplicate = await Transaction.findOne({ note: { $regex: refTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),$options: 'i' } });
      if (duplicate) {
        return res.json({ status: 'skipped', reason: 'Duplicate reference ID' });
      }
    }

    // Match member by UPI ID first, then by name (case-insensitive)
    let member = null;
    if (senderUpi) {
      member = await User.findOne({ upiId: senderUpi.toLowerCase().trim() });
    }
    if (!member && senderName) {
      member = await User.findOne({ name: new RegExp(`^${senderName.trim()}$`, 'i') });
    }
    if (!member) {
      return res.status(200).json({ status: 'unmatched', reason: 'No member matched sender UPI/name' });
    }

    // Run waterfall repayment: Extra Principal -> Interest -> Own Money
    const activeLoans = await Loan.find({ borrower: member._id, status: 'active' }).sort({ borrowedAt: 1 });
    let remainingPayment = numericAmount;
    const notes = [];

    for (const loan of activeLoans) {
      if (remainingPayment <= 0) break;

      const principalDue = Number(Math.max(0, loan.extraAmount - loan.extraRepaid).toFixed(2));
      if (principalDue > 0 && remainingPayment > 0) {
        const payPrincipal = Number(Math.min(remainingPayment, principalDue).toFixed(2));
        loan.extraRepaid = Number((loan.extraRepaid + payPrincipal).toFixed(2));
        remainingPayment = Number((remainingPayment - payPrincipal).toFixed(2));

        let dist = 0;
        loan.lenders.forEach((lender, idx) => {
          let part = Number((payPrincipal * lender.share).toFixed(2));
          if (idx === loan.lenders.length - 1) part = Number((payPrincipal - dist).toFixed(2));
          dist += part;
          lender.repaidPrincipal = Number(((lender.repaidPrincipal || 0) + part).toFixed(2));
        });
        notes.push(`Extra Principal ₹${payPrincipal}`);
      }

      if (Number(Math.max(0, loan.extraAmount - loan.extraRepaid).toFixed(2)) === 0 && remainingPayment > 0) {
        const { interest } = computeCompoundInterest(loan.extraAmount, loan.borrowedAt);
        const interestDue = Number(Math.max(0, interest - loan.interestPaid).toFixed(2));
        if (interestDue > 0) {
          const payInterest = Number(Math.min(remainingPayment, interestDue).toFixed(2));
          loan.interestPaid = Number((loan.interestPaid + payInterest).toFixed(2));
          remainingPayment = Number((remainingPayment - payInterest).toFixed(2));

          let distInt = 0;
          loan.lenders.forEach((lender, idx) => {
            let part = Number((payInterest * lender.share).toFixed(2));
            if (idx === loan.lenders.length - 1) part = Number((payInterest - distInt).toFixed(2));
            distInt += part;
            lender.interestReceived = Number(((lender.interestReceived || 0) + part).toFixed(2));
          });
          notes.push(`Interest ₹${payInterest}`);
        }
        if (Number(Math.max(0, interest - loan.interestPaid).toFixed(2)) === 0) {
          loan.status = 'settled';
        }
      }
      await loan.save();
    }

    if (notes.length > 0 && remainingPayment > 0) {
      notes.push(`Own/Savings ₹${remainingPayment}`);
    }

    const tx = await Transaction.create({
      user: member._id,
      type: 'deposit',
      amount: numericAmount,
      note: `Auto-Sync UPI ${refTag} ${notes.length ? '— Repaid: ' + notes.join(', ') : ''}`.trim(),
      date: emailDate ? new Date(emailDate) : new Date(),
      status: 'active',
      source: 'bank_email_sync'
    });

    res.status(201).json({ status: 'synced', transactionId: tx._id, member: member.name });
  } catch (err) {
    console.error('Bank sync error:', err.message);
    res.status(500).json({ error: 'Sync failed.' });
  }
});

// Soft-delete / cancel a transaction (ADMIN ONLY — preserves audit trail)
app.delete('/api/transactions/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const tx = await Transaction.findById(req.params.id);
    if (!tx) return res.status(404).json({ error: 'Transaction not found.' });

    if (tx.status === 'cancelled') {
      return res.status(400).json({ error: 'Transaction is already cancelled.' });
    }

    tx.status = 'cancelled';
    tx.cancelledAt = new Date();
    tx.cancelledBy = req.user.id;
    await tx.save();

    await Loan.updateMany({ transaction: tx._id }, { $set: { status: 'cancelled' } });

    res.json({ cancelled: true, transaction: tx });
  } catch (err) {
    res.status(500).json({ error: 'Could not cancel transaction.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});