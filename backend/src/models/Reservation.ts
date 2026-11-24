import mongoose, { Schema, Document, Types } from 'mongoose';

export type ReservationStatus =
  | 'PENDING'
  | 'CONFIRMED'
  | 'CANCELLED'
  | 'COMPLETED'
  | 'EXPIRED'
  | 'REJECTED'
  // Lowercase variants used by hotel/event/owner flows
  | 'pending'
  | 'confirmed'
  | 'cancelled'
  | 'completed'
  | 'checked_in'
  | 'no_show'
  | 'rejected'
  | 'expired';

export type PaymentStatus = 'unpaid' | 'pending' | 'paid' | 'failed' | 'refunded';

export type BookingType = 'TABLE' | 'ROOM' | 'SEAT' | 'COWORKING';

export type PaymentOption = 'online' | 'on_arrival' | 'partial' | 'deposit' | 'pay_at_hotel';

export type CheckInStatus = 'pending' | 'not_checked_in' | 'checked_in' | 'no_show';
export type ReservationExtraUnit = 'once' | 'per_night' | 'per_person';

export interface IReservationExtraItem {
  key: string;
  name: string;
  unitPrice: number;
  quantity: number;
  unit: ReservationExtraUnit;
}

/** A café/restaurant menu pre-order line attached to a table reservation. */
export interface IReservationMenuLine {
  menuItemId?: Types.ObjectId | string;
  name: string;
  unitPrice: number;
  quantity: number;
}

export interface IReservationPriceBreakdown {
  subtotal?: number;
  taxes?: number;
  discount?: number;
  serviceFee?: number;
  extrasTotal?: number;
  total?: number;
  currency?: string;
}

/** Extra runtime fields persisted on reservations by the various owner/checkout flows. */
export interface IReservationExtra {
  // Identifiers
  reservationCode?: string;
  // Guest / customer contact (legacy: guest*, newer: customer*)
  customerFirstName?: string;
  customerLastName?: string;
  customerEmail?: string;
  customerPhone?: string;
  // Pricing
  amountPaid?: number;
  remainingAmount?: number;
  paymentOption?: PaymentOption;
  paymentMethod?: string;
  // Reservable unit / catalog
  reservableUnitId?: Types.ObjectId | string;
  reservableType?: 'table' | 'room' | 'seat' | 'ticket';
  orderType?: 'standard' | 'with_menu' | 'event_ticket';
  peopleCount?: number;
  adults?: number;
  children?: number;
  childrenAges?: number[];
  roomsCount?: number;
  // Check-in lifecycle
  checkInStatus?: CheckInStatus;
  checkedInAt?: Date;
  checkedInBy?: Types.ObjectId | string;
  // Stay timing
  reservationDate?: Date;
  nights?: number;
  guestCountry?: string;
  guestCity?: string;
  idNumber?: string;
  nationality?: string;
  dateOfBirth?: Date;
  arrivalTime?: string;
  specialRequest?: string;
  needBabyBed?: boolean;
  needExtraBed?: boolean;
  accessibilityRequest?: string;
  acceptedHotelPolicy?: boolean;
  acceptedPlatformTerms?: boolean;
  extras?: IReservationExtraItem[];
  extrasTotal?: number;
  /** Café/restaurant menu pre-order lines (when orderType === 'with_menu'). */
  menuOrder?: IReservationMenuLine[];
  menuTotal?: number;
  priceBreakdown?: IReservationPriceBreakdown;
  cancellationDeadline?: Date;
  holdId?: Types.ObjectId | string;
  /** Pending booking requests auto-expire at this instant (see BOOKING_REQUEST_TTL_HOURS). */
  expiresAt?: Date;
  /** sha256 of the secret in the customer's confirmation link (never the secret itself). */
  accessTokenHash?: string;
  /** Client-supplied key making a repeated submission return the same reservation. */
  idempotencyKey?: string;
  /** Rooms occupied by this booking (multi-room). `roomId` stays the first one for legacy readers. */
  roomIds?: Types.ObjectId[];
  /** 'entire' = the whole property is booked (no room). */
  unitScope?: 'room' | 'entire';
  /** Demonstration booking: never a commercial transaction. */
  isDemo?: boolean;
  bookingMode?: 'request' | 'instant';
  statusHistory?: {
    from?: string;
    to: string;
    byUserId?: Types.ObjectId | string;
    byRole?: string;
    reason?: string;
    at: Date;
  }[];
  // QR + reminders + reviews
  qrCodeData?: string;
  qrCodeImageUrl?: string;
  reminderEmailSentAt?: Date;
  reviewRequestSentAt?: Date;
}

export interface IReservation extends Document, IReservationExtra {
  userId: Types.ObjectId;
  venueId: Types.ObjectId;
  eventId?: Types.ObjectId;
  bookingType: BookingType;
  tableId?: Types.ObjectId;
  roomId?: Types.ObjectId;
  seatId?: Types.ObjectId;
  startAt: Date;
  endAt: Date;
  status: ReservationStatus;
  paymentStatus: PaymentStatus;
  confirmationCode: string;
  totalPrice: number;
  guestFirstName?: string;
  guestLastName?: string;
  guestPhone?: string;
  partySize?: number;
  notes?: string;
  source?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ReservationSchema = new Schema<IReservation>(
  {
    // Guest booking requests (source 'web-request') have no account.
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: function (this: { source?: string }) { return this.source !== 'web-request'; } },
    venueId: { type: Schema.Types.ObjectId, ref: 'Venue', required: true },
    eventId: { type: Schema.Types.ObjectId, ref: 'Event' },
    bookingType: { type: String, enum: ['TABLE', 'ROOM', 'SEAT', 'COWORKING'], required: true },
    tableId: { type: Schema.Types.ObjectId, ref: 'Table' },
    roomId: { type: Schema.Types.ObjectId, ref: 'Room' },
    seatId: { type: Schema.Types.ObjectId, ref: 'Seat' },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    status: {
      type: String,
      enum: [
        'PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED', 'EXPIRED',
        'pending', 'confirmed', 'cancelled', 'completed', 'checked_in', 'no_show',
        'rejected', 'expired', 'REJECTED', 'NO_SHOW',
      ],
      default: 'CONFIRMED',
    },
    paymentStatus: { type: String, enum: ['unpaid', 'pending', 'paid', 'failed', 'refunded'], default: 'unpaid' },
    confirmationCode: { type: String, required: true, unique: true },
    totalPrice: { type: Number, required: true, default: 0 },
    guestFirstName: { type: String },
    guestLastName: { type: String },
    guestPhone: { type: String },
    partySize: { type: Number },
    notes: { type: String },
    source: { type: String, default: 'web' },

    // ── Extras used by hotel/event/owner flows ──
    reservationCode: { type: String, index: true },
    customerFirstName: { type: String },
    customerLastName: { type: String },
    customerEmail: { type: String },
    customerPhone: { type: String },
    amountPaid: { type: Number },
    remainingAmount: { type: Number },
    paymentOption: { type: String, enum: ['online', 'on_arrival', 'partial', 'deposit', 'pay_at_hotel'] },
    paymentMethod: { type: String },
    reservableUnitId: { type: Schema.Types.ObjectId, ref: 'ReservableUnit' },
    reservableType: { type: String, enum: ['table', 'room', 'seat', 'ticket'] },
    orderType: { type: String, enum: ['standard', 'with_menu', 'event_ticket'] },
    peopleCount: { type: Number },
    adults: { type: Number },
    children: { type: Number },
    childrenAges: { type: [Number], default: [] },
    roomsCount: { type: Number },
    checkInStatus: { type: String, enum: ['pending', 'not_checked_in', 'checked_in', 'no_show'], default: 'pending' },
    checkedInAt: { type: Date },
    checkedInBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reservationDate: { type: Date },
    nights: { type: Number },
    guestCountry: { type: String },
    guestCity: { type: String },
    idNumber: { type: String },
    nationality: { type: String },
    dateOfBirth: { type: Date },
    arrivalTime: { type: String },
    specialRequest: { type: String },
    needBabyBed: { type: Boolean, default: false },
    needExtraBed: { type: Boolean, default: false },
    accessibilityRequest: { type: String },
    acceptedHotelPolicy: { type: Boolean, default: false },
    acceptedPlatformTerms: { type: Boolean, default: false },
    extras: {
      type: [
        {
          key: { type: String, required: true },
          name: { type: String, required: true },
          unitPrice: { type: Number, required: true },
          quantity: { type: Number, default: 1 },
          unit: { type: String, enum: ['once', 'per_night', 'per_person'], default: 'once' },
        },
      ],
      default: [],
    },
    extrasTotal: { type: Number, default: 0 },
    menuOrder: {
      type: [
        {
          menuItemId: { type: Schema.Types.ObjectId, ref: 'MenuItem' },
          name: { type: String, required: true },
          unitPrice: { type: Number, required: true },
          quantity: { type: Number, default: 1, min: 1 },
        },
      ],
      default: [],
    },
    menuTotal: { type: Number, default: 0 },
    priceBreakdown: {
      subtotal: { type: Number },
      taxes: { type: Number },
      discount: { type: Number },
      serviceFee: { type: Number },
      cleaningFee: { type: Number },
      extrasTotal: { type: Number },
      total: { type: Number },
      currency: { type: String, default: 'TND' },
    },
    cancellationDeadline: { type: Date },
    holdId: { type: Schema.Types.ObjectId, ref: 'ReservationHold' },
    expiresAt: { type: Date },
    accessTokenHash: { type: String, select: false },
    idempotencyKey: { type: String },
    roomIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Room' }], default: undefined },
    unitScope: { type: String, enum: ['room', 'entire'] },
    isDemo: { type: Boolean, default: false, index: true },
    bookingMode: { type: String, enum: ['request', 'instant'] },
    statusHistory: {
      type: [
        {
          from: { type: String },
          to: { type: String, required: true },
          byUserId: { type: Schema.Types.ObjectId, ref: 'User' },
          byRole: { type: String },
          reason: { type: String, maxlength: 500 },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    qrCodeData: { type: String },
    qrCodeImageUrl: { type: String },
    reminderEmailSentAt: { type: Date },
    reviewRequestSentAt: { type: Date },
  },
  { timestamps: true }
);

ReservationSchema.index({ tableId: 1, startAt: 1, endAt: 1 });
ReservationSchema.index({ roomId: 1, startAt: 1, endAt: 1 });
ReservationSchema.index({ roomIds: 1, startAt: 1, endAt: 1 });
ReservationSchema.index({ status: 1, expiresAt: 1 });
ReservationSchema.index({ venueId: 1, bookingType: 1, status: 1, startAt: 1 });
ReservationSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
ReservationSchema.index({ seatId: 1, startAt: 1 });
ReservationSchema.index({ userId: 1, createdAt: -1 });
ReservationSchema.index({ venueId: 1, bookingType: 1, startAt: 1 });
export const Reservation = mongoose.model<IReservation>('Reservation', ReservationSchema);
