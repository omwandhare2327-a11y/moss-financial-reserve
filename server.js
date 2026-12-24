require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const User = require('./models/User');
const Transaction = require('./models/Transaction');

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

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    app: 'Moss Financial Reserve is running!',
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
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
      role: 'member', // Always locked to member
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

// Helper: Calculate 5% monthly compound interest on overdraft (only active transactions)
function calculateMemberStats(transactions) {
  const membersMap = {};

  const activeTx = transactions.filter((tx) => tx.status !== 'cancelled');
  const sorted = [...activeTx].sort((a, b) => new Date(a.date) - new Date(b.date));

  for (const tx of sorted) {
    const uid = tx.user._id.toString();
    if (!membersMap[uid]) {
      membersMap[uid] = {
        userId: uid,
        name: tx.user.name,
        email: tx.user.email,
        totalSaved: 0,
        totalWithdrawn: 0,
        netBalance: 0,
        overdraftStart: null,
        overdraftPrincipal: 0,
        monthsElapsed: 0,
        interestDue: 0,
        totalPayable: 0
      };
    }

    const m = membersMap[uid];
    if (tx.type === 'deposit') {
      m.totalSaved += tx.amount;
      m.netBalance += tx.amount;
      if (m.netBalance >= 0) m.overdraftStart = null;
    } else {
      m.totalWithdrawn += tx.amount;
      m.netBalance -= tx.amount;
      if (m.netBalance < 0 && !m.overdraftStart) {
        m.overdraftStart = tx.date;
      }
    }
  }

  let groupSaved = 0;
  let groupWithdrawn = 0;
  let groupOverdraftPrincipal = 0;
  let groupInterestDue = 0;
  let groupTotalPayable = 0;

  const now = Date.now();
  const members = Object.values(membersMap).map((m) => {
    if (m.netBalance < 0 && m.overdraftStart) {
      const principal = Math.abs(m.netBalance);
      const msElapsed = Math.max(0, now - new Date(m.overdraftStart).getTime());
      const daysElapsed = msElapsed / (1000 * 60 * 60 * 24);
      const monthsToCharge = Math.floor(daysElapsed / 30) + 1;
      const payable = principal * Math.pow(1.05, monthsToCharge);

      m.overdraftPrincipal = Number(principal.toFixed(2));
      m.monthsElapsed = monthsToCharge;
      m.interestDue = Number((payable - principal).toFixed(2));
      m.totalPayable = Number(payable.toFixed(2));
    }

    m.totalSaved = Number(m.totalSaved.toFixed(2));
    m.totalWithdrawn = Number(m.totalWithdrawn.toFixed(2));
    m.netBalance = Number(m.netBalance.toFixed(2));

    groupSaved += m.totalSaved;
    groupWithdrawn += m.totalWithdrawn;
    groupOverdraftPrincipal += m.overdraftPrincipal;
    groupInterestDue += m.interestDue;
    groupTotalPayable += m.totalPayable;

    return m;
  });

  return {
    members,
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

// Get full dashboard (totals, member standings, and full audit log)
app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const transactions = await Transaction.find()
      .populate('user', 'name email role')
      .populate('cancelledBy', 'name email')
      .sort({ date: -1 });

    const stats = calculateMemberStats(transactions);
    res.json({ ...stats, transactions });
  } catch (err) {
    res.status(500).json({ error: 'Could not load dashboard.' });
  }
});

// Add a deposit or withdrawal (ADMIN ONLY so no member can fake entries)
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

    const tx = await Transaction.create({
      user: targetUser._id,
      type,
      amount: numericAmount,
      note: note ? note.trim() : '',
      date: date ? new Date(date) : new Date(),
      status: 'active',
      source: 'manual'
    });

    const populated = await tx.populate('user', 'name email role');
    res.status(201).json({ transaction: populated });
  } catch (err) {
    res.status(500).json({ error: 'Could not save transaction.' });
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

    res.json({ cancelled: true, transaction: tx });
  } catch (err) {
    res.status(500).json({ error: 'Could not cancel transaction.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});