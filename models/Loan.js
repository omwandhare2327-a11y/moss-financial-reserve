const mongoose = require('mongoose');

const lenderShareSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  name: {
    type: String,
    required: true
  },
  amount: {
    type: Number,
    required: true
  },
  share: {
    type: Number,
    required: true
  },
  repaidPrincipal: {
    type: Number,
    default: 0
  },
  interestReceived: {
    type: Number,
    default: 0
  }
}, { _id: false });

const loanSchema = new mongoose.Schema({
  borrower: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  transaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },
  ownAmountUsed: {
    type: Number,
    default: 0
  },
  extraAmount: {
    type: Number,
    required: true,
    min: 0.01
  },
  extraRepaid: {
    type: Number,
    default: 0
  },
  interestPaid: {
    type: Number,
    default: 0
  },
  lenders: {
    type: [lenderShareSchema],
    default: []
  },
  borrowedAt: {
    type: Date,
    default: Date.now
  },
  status: {
    type: String,
    enum: ['active', 'settled', 'cancelled'],
    default: 'active'
  }
}, { timestamps: true });

module.exports = mongoose.model('Loan', loanSchema);
