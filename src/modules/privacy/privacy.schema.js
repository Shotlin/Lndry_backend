import { AUDIENCES, LANGS, PURPOSES } from './privacy.notice.js'

const tags = ['Privacy']
const bearer = [{ bearerAuth: [] }]
const uuid = { type: 'string', format: 'uuid' }
const phone = { type: 'string', pattern: '^[+0-9][0-9 \\-]{8,18}[0-9]$' }

export const noticeSchema = {
  tags,
  summary: 'Privacy notice (public)',
  querystring: {
    type: 'object',
    properties: {
      audience: { type: 'string', enum: AUDIENCES, default: 'CUSTOMER' },
      lang: { type: 'string', enum: LANGS, default: 'en' },
    },
  },
}

export const mine = (summary) => ({ tags, summary, security: bearer })

export const saveConsentsSchema = {
  ...mine('Record consent choices (append-only)'),
  body: {
    type: 'object',
    required: ['notice_version', 'lang', 'audience', 'adult_confirmed', 'choices'],
    properties: {
      notice_version: { type: 'string', minLength: 1, maxLength: 30 },
      lang: { type: 'string', enum: LANGS },
      audience: { type: 'string', enum: AUDIENCES },
      adult_confirmed: { type: 'boolean' },
      choices: {
        type: 'array',
        minItems: 1,
        maxItems: PURPOSES.length,
        items: {
          type: 'object',
          required: ['purpose', 'granted'],
          properties: { purpose: { type: 'string', enum: PURPOSES }, granted: { type: 'boolean' } },
        },
      },
    },
  },
}

export const createRequestSchema = {
  ...mine('Ask for a correction, access, or raise a complaint'),
  body: {
    type: 'object',
    required: ['type', 'message'],
    properties: {
      type: { type: 'string', enum: ['CORRECTION', 'GRIEVANCE', 'ACCESS', 'OTHER'] },
      message: { type: 'string', minLength: 3, maxLength: 2000 },
    },
  },
}

export const nomineeSchema = {
  ...mine('Nominate a person'),
  body: {
    type: 'object',
    required: ['name', 'phone', 'relation'],
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 120 },
      phone,
      relation: { type: 'string', minLength: 2, maxLength: 60 },
    },
  },
}

const otpFields = {
  challenge_id: uuid,
  otp: { type: 'string', minLength: 4, maxLength: 8 },
  reason: { type: 'string', maxLength: 500 },
}

export const deleteSchema = {
  ...mine('Delete my account (OTP confirmed, 30 days to change your mind)'),
  body: { type: 'object', required: ['challenge_id', 'otp'], properties: otpFields },
}

export const webDeleteSchema = {
  tags,
  summary: 'Delete an account from the website (public, OTP confirmed)',
  body: {
    type: 'object',
    required: ['phone', 'challenge_id', 'otp'],
    properties: { phone: { ...phone, minLength: 10, maxLength: 15 }, ...otpFields },
  },
}
