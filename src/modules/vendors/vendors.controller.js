import { success, error } from '../../utils/apiResponse.js'
import { sendCaughtError } from '../../utils/db-errors.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { getDefaultCatalogue, buildDefaultPriceSheet, parseDefaultPriceSheet } from './vendor-rates-sheet.js'

export class VendorsController {
  constructor(service) {
    this.service = service
  }

  async apply(request, reply) {
    try {
      const vendor = await this.service.apply(request.user.id, request.body)
      return reply.code(201).send(success(vendor, 'Application submitted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Onboarding failed')
    }
  }

  async getProfile(request, reply) {
    try {
      const profile = await this.service.getProfile(request.user.id)
      if (!profile) {
        return reply.code(404).send(error('Vendor profile not found', 'NOT_FOUND'))
      }
      return reply.send(success(profile, 'Vendor profile fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to load profile')
    }
  }

  async updateProfile(request, reply) {
    try {
      const profile = await this.service.updateProfile(request.user.id, request.body)
      return reply.send(success(profile, 'Vendor profile updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Update failed')
    }
  }

  async uploadDocument(request, reply) {
    const { documentType, fileUrl } = request.body
    try {
      const doc = await this.service.uploadDocument(request.user.id, documentType, fileUrl)
      return reply.code(201).send(success(doc, 'Document uploaded successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Upload failed')
    }
  }

  async adminList(request, reply) {
    try {
      const { vendors, total } = await this.service.adminList(request.query)
      return reply.send(success(vendors, 'Vendors list fetched', { total }))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to list vendors')
    }
  }

  async adminGetDetails(request, reply) {
    try {
      const details = await this.service.adminGetDetails(request.params.id)
      if (!details) {
        return reply.code(404).send(error('Vendor not found', 'NOT_FOUND'))
      }

      // Mask private file URLs with preview proxy URLs for admins
      if (details.documents && Array.isArray(details.documents)) {
        details.documents = details.documents.map(doc => ({
          ...doc,
          file_url: `/api/v1/vendors/admin/documents/${doc.id}/preview`
        }))
      }

      return reply.send(success(details, 'Vendor details fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to get vendor details')
    }
  }

  async adminCreateVendor(request, reply) {
    try {
      const vendor = await this.service.adminCreateVendor(request.user.id, request.body)
      return reply.code(201).send(success(vendor, 'Vendor created'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Could not create vendor')
    }
  }

  async adminUploadVendorDocument(request, reply) {
    const data = await request.file()
    if (!data) return reply.code(400).send(error('No file provided'))
    const documentType = data.fields.document_type?.value
    if (!documentType) return reply.code(400).send(error('document_type is required'))
    try {
      const filename = `${crypto.randomUUID()}${path.extname(data.filename)}`
      const storageDir = path.join(process.cwd(), 'storage', 'documents')
      fs.mkdirSync(storageDir, { recursive: true })
      const writeStream = fs.createWriteStream(path.join(storageDir, filename))
      await new Promise((resolve, reject) => {
        data.file.pipe(writeStream)
        writeStream.on('finish', resolve)
        writeStream.on('error', reject)
        data.file.on('error', reject)
      })
      const doc = await this.service.adminAddVendorDocument(request.params.id, documentType, `private://documents/${filename}`)
      return reply.code(201).send(success(doc, 'Document uploaded'))
    } catch (err) {
      request.log.error({ err }, 'Admin vendor document upload failed')
      return sendCaughtError(reply, err, 'Upload failed')
    }
  }

  async adminDeleteVendorDocument(request, reply) {
    try {
      await this.service.adminDeleteVendorDocument(request.params.id, request.params.documentId)
      return reply.send(success(null, 'Document removed'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Could not remove document')
    }
  }

  async adminUpdateDetails(request, reply) {
    try {
      const vendor = await this.service.adminUpdateDetails(request.params.id, request.body)
      return reply.send(success(vendor, 'Application details updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update application details')
    }
  }

  async adminSetActive(request, reply) {
    try {
      const result = await this.service.adminSetActive(request.params.id, request.body.active)
      return reply.send(success(result, request.body.active ? 'Vendor activated' : 'Vendor deactivated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Could not change vendor status')
    }
  }

  async adminDeleteVendor(request, reply) {
    try {
      const result = await this.service.adminDeleteVendor(request.params.id)
      return reply.send(success(result, 'Vendor deleted'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Could not delete vendor')
    }
  }

  async adminReview(request, reply) {
    try {
      const vendor = await this.service.adminReview(request.params.id, request.body)
      return reply.send(success(vendor, 'Vendor application status updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Review action failed')
    }
  }

  async previewKycDocument(request, reply) {
    const { documentId } = request.params
    try {
      const { buffer, contentType } = await this.service.previewKycDocument(documentId, request.user)
      return reply
        .code(200)
        .header('Content-Type', contentType)
        .send(buffer)
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to preview KYC document')
    }
  }

  // ─── LNDRY MVP Application & Profile Endpoints ───────────

  async createApplication(request, reply) {
    try {
      const vendor = await this.service.createApplication(request.user.id, request.body)
      return reply.code(201).send(success(vendor, 'Draft application created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create application')
    }
  }

  async getApplicationMe(request, reply) {
    try {
      const res = await this.service.getApplicationMe(request.user.id)
      return reply.send(success(res, 'Application loaded successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to load application')
    }
  }

  async updateApplicationOwner(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.updateApplicationOwner(request.user.id, id, request.body)
      return reply.send(success(vendor, 'Application owner info updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update owner info')
    }
  }

  async updateApplicationBusiness(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.updateApplicationBusiness(request.user.id, id, request.body)
      return reply.send(success(vendor, 'Application business info updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update business info')
    }
  }

  async updateApplicationLocation(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.updateApplicationLocation(request.user.id, id, request.body)
      return reply.send(success(vendor, 'Application location updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update location')
    }
  }

  async updateApplicationRadius(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.updateApplicationRadius(request.user.id, id, request.body)
      return reply.send(success(vendor, 'Application radius updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update radius')
    }
  }

  async uploadApplicationDocument(request, reply) {
    const { id } = request.params
    const data = await request.file()
    if (!data) {
      return reply.code(400).send(error('No file provided'))
    }

    const documentType = data.fields.document_type?.value
    if (!documentType) {
      return reply.code(400).send(error('document_type is required'))
    }

    try {
      const documentId = crypto.randomUUID()
      const extension = path.extname(data.filename)
      const filename = `${documentId}${extension}`
      
      const storageDir = path.join(process.cwd(), 'storage', 'documents')
      if (!fs.existsSync(storageDir)) {
        fs.mkdirSync(storageDir, { recursive: true })
      }
      
      const filePath = path.join(storageDir, filename)
      const writeStream = fs.createWriteStream(filePath)
      
      await new Promise((resolve, reject) => {
        data.file.pipe(writeStream)
        data.file.on('end', resolve)
        data.file.on('error', reject)
      })

      const fileUrl = `private://documents/${filename}`
      const doc = await this.service.addApplicationDocument(request.user.id, id, documentType, fileUrl)
      return reply.code(201).send(success({ document_id: doc.id }, 'Document uploaded successfully'))
    } catch (err) {
      request.log.error({ err }, 'Onboarding document upload failed')
      return sendCaughtError(reply, err, 'Upload failed')
    }
  }

  async deleteApplicationDocument(request, reply) {
    const { id, documentId } = request.params
    try {
      await this.service.deleteApplicationDocument(request.user.id, id, documentId)
      return reply.send(success(null, 'Document removed successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete document')
    }
  }

  async submitApplication(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.submitApplication(request.user.id, id)
      return reply.send(success(vendor, 'Application submitted for approval'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Submission failed')
    }
  }

  async resubmitApplication(request, reply) {
    const { id } = request.params
    try {
      const vendor = await this.service.resubmitApplication(request.user.id, id)
      return reply.send(success(vendor, 'Application resubmitted for approval'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Resubmission failed')
    }
  }

  async getProfileLndry(request, reply) {
    try {
      const profile = await this.service.getPublicPreview(request.user.id)
      return reply.send(success(profile, 'Profile fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to load profile')
    }
  }

  async updateProfileLndry(request, reply) {
    try {
      const profile = await this.service.updateProfile(request.user.id, request.body)
      return reply.send(success(profile, 'Profile updated successfully'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message || 'Failed to update profile', err.code))
    }
  }

  async updateProfileLocation(request, reply) {
    try {
      const profile = await this.service.updateProfileLocation(request.user.id, request.body)
      return reply.send(success(profile, 'Profile location updated, review triggered'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update location')
    }
  }

  async publishProfile(request, reply) {
    try {
      const profile = await this.service.publishProfile(request.user.id)
      return reply.send(success(profile, 'Profile published successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to publish profile')
    }
  }

  async getVendorCategories(request, reply) {
    try {
      const categories = await this.service.getVendorCategories()
      return reply.send(success(categories, 'Vendor categories fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch categories')
    }
  }

  async getVendorServices(request, reply) {
    try {
      const { status, category_id, page, limit } = request.query || {}
      const res = await this.service.getVendorServices(request.user.id, { status, categoryId: category_id, page: page ? +page : 1, limit: limit ? +limit : 20 })
      return reply.send(success(res.services, 'Vendor services fetched successfully', { total: res.total, page: res.page, limit: res.limit }))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch services')
    }
  }

  async getReconciliationCatalogue(request, reply) {
    try {
      const res = await this.service.getReconciliationCatalogue(request.user.id)
      return reply.send(success(res, 'Reconciliation catalogue fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch catalogue')
    }
  }

  async createVendorServiceDraft(request, reply) {
    try {
      const payload = request.body || {}
      const { category_id } = payload
      if (!category_id) return reply.code(400).send(error('category_id is required'))
      const res = await this.service.createVendorServiceDraft(request.user.id, payload)
      return reply.code(201).send(success(res, 'Service created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create service')
    }
  }

  async getVendorServiceDetails(request, reply) {
    const { serviceId } = request.params
    try {
      const res = await this.service.getVendorServiceDetails(request.user.id, serviceId)
      return reply.send(success(res, 'Service details fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch service details')
    }
  }

  async updateVendorService(request, reply) {
    const { serviceId } = request.params
    try {
      const res = await this.service.updateVendorService(request.user.id, serviceId, request.body || {})
      return reply.send(success(res, 'Service updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update service')
    }
  }

  async deleteVendorService(request, reply) {
    const { serviceId } = request.params
    try {
      await this.service.deleteVendorService(request.user.id, serviceId)
      return reply.send(success(null, 'Service deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete service')
    }
  }

  async addGarmentRate(request, reply) {
    const { serviceId } = request.params
    try {
      const res = await this.service.addGarmentRate(request.user.id, serviceId, request.body)
      return reply.code(201).send(success(res, 'Garment rate added successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to add garment rate')
    }
  }

  async updateGarmentRate(request, reply) {
    const { serviceId, id } = request.params
    try {
      await this.service.updateGarmentRate(request.user.id, serviceId, id, request.body)
      return reply.send(success(null, 'Garment rate updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update garment rate')
    }
  }

  async deleteGarmentRate(request, reply) {
    const { serviceId, id } = request.params
    try {
      await this.service.deleteGarmentRate(request.user.id, serviceId, id)
      return reply.send(success(null, 'Garment rate deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete garment rate')
    }
  }

  async bulkUpsertGarmentRates(request, reply) {
    const { serviceId } = request.params
    const { garment_rates } = request.body || {}
    if (!Array.isArray(garment_rates)) return reply.code(400).send(error('garment_rates array is required'))
    try {
      await this.service.bulkUpsertGarmentRates(request.user.id, serviceId, garment_rates)
      return reply.send(success(null, 'Garment rates bulk upsert completed'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to bulk upsert garment rates')
    }
  }

  async publishService(request, reply) {
    const { serviceId } = request.params
    try {
      await this.service.publishService(request.user.id, serviceId)
      return reply.send(success(null, 'Service published successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to publish service')
    }
  }

  async unpublishService(request, reply) {
    const { serviceId } = request.params
    const { reason } = request.body || {}
    try {
      await this.service.unpublishService(request.user.id, serviceId, reason)
      return reply.send(success(null, 'Service unpublished successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to unpublish service')
    }
  }

  // ─── Admin review of vendor-created services ───────────────────────────

  async listServicesForReview(request, reply) {
    const { status, page, limit } = request.query || {}
    try {
      const res = await this.service.listServicesForReview({
        status,
        page: page ? +page : 1,
        limit: limit ? +limit : 20,
      })
      return reply.send(success(res, 'Vendor services fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch vendor services')
    }
  }

  async approveService(request, reply) {
    const { id } = request.params
    try {
      const res = await this.service.approveVendorServiceAdmin(id, request.user.id)
      return reply.send(success(res, 'Service approved'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to approve service')
    }
  }

  async rejectService(request, reply) {
    const { id } = request.params
    const { reason } = request.body || {}
    try {
      const res = await this.service.rejectVendorServiceAdmin(id, request.user.id, reason)
      return reply.send(success(res, 'Service rejected'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to reject service')
    }
  }

  async recalculateServiceRate(request, reply) {
    const { rateId } = request.params
    const { rate_paise, reason } = request.body || {}
    try {
      const res = await this.service.adminRecalculateServiceRate(rateId, parseInt(rate_paise, 10) || 0, reason)
      return reply.send(success(res, 'Rate updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update rate')
    }
  }

  async getCapacity(request, reply) {
    try {
      const res = await this.service.getCapacity(request.user.id)
      return reply.send(success(res, 'Capacity settings fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch capacity settings')
    }
  }

  async updateDailyLimit(request, reply) {
    const { max_orders_per_day } = request.body || {}
    if (max_orders_per_day === undefined) return reply.code(400).send(error('max_orders_per_day is required'))
    try {
      const capacityRequest = await this.service.requestCapacityChange(request.user.id, max_orders_per_day)
      return reply.send(success(capacityRequest, 'Capacity change requested — pending admin approval'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to request capacity change')
    }
  }

  // ─── Admin review of capacity requests ─────────────────────────────────

  async adminListCapacityRequests(request, reply) {
    const { status, page, limit } = request.query || {}
    try {
      const res = await this.service.adminListCapacityRequests({
        status: status || 'PENDING',
        page: page ? +page : 1,
        limit: limit ? +limit : 20,
      })
      return reply.send(success(res.requests, 'Capacity requests fetched', { total: res.total }))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch capacity requests')
    }
  }

  async adminGetVendorCapacity(request, reply) {
    try {
      const res = await this.service.adminGetVendorCapacity(request.params.id)
      return reply.send(success(res, 'Vendor capacity fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch vendor capacity')
    }
  }

  async approveCapacityRequest(request, reply) {
    const { id } = request.params
    const { adminNote } = request.body || {}
    try {
      const res = await this.service.adminReviewCapacityRequest(id, request.user.id, { status: 'APPROVED', adminNote })
      return reply.send(success(res, 'Capacity request approved'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to approve capacity request')
    }
  }

  async rejectCapacityRequest(request, reply) {
    const { id } = request.params
    const { adminNote } = request.body || {}
    try {
      const res = await this.service.adminReviewCapacityRequest(id, request.user.id, { status: 'REJECTED', adminNote })
      return reply.send(success(res, 'Capacity request rejected'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to reject capacity request')
    }
  }

  async adminSetDailyCapacity(request, reply) {
    const { id } = request.params
    const { max_orders_per_day } = request.body || {}
    if (max_orders_per_day === undefined) return reply.code(400).send(error('max_orders_per_day is required'))
    try {
      const res = await this.service.adminSetDailyCapacity(id, max_orders_per_day, request.user.id)
      return reply.send(success(res, 'Daily capacity updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update daily capacity')
    }
  }

  async adminSetVendorType(request, reply) {
    const { id } = request.params
    const { vendor_type: vendorType } = request.body || {}
    try {
      const res = await this.service.adminSetVendorType(id, vendorType, request.user.id, {
        ip: request.ip ?? null,
        userAgent: request.headers?.['user-agent'] ?? null,
      })
      return reply.send(success(res, 'Vendor type updated'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message || 'Failed to update vendor type', err.code))
    }
  }

  async adminSetOffering(request, reply) {
    const { id } = request.params
    try {
      const res = await this.service.adminSetOffering(id, request.body || {}, request.user.id, {
        ip: request.ip ?? null,
        userAgent: request.headers?.['user-agent'] ?? null,
      })
      return reply.send(success(res, 'Vendor offering updated'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message || 'Failed to update vendor offering', err.code))
    }
  }

  async adminSetGoogleBusiness(request, reply) {
    const { id } = request.params
    const {
      google_business_url: url,
      google_rating: rating,
      google_review_count: reviewCount,
      google_business_name: businessName,
    } = request.body || {}
    try {
      const result = await this.service.adminSetGoogleBusiness(
        id,
        { url: url ?? '', rating, reviewCount, businessName },
        request.user.id,
        { ip: request.ip ?? null, userAgent: request.headers?.['user-agent'] ?? null }
      )
      return reply.send(success(result, result.cleared ? 'Google Business link removed' : 'Google Business Profile saved'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message || 'Failed to update Google Business link', err.code))
    }
  }

  async adminSetCanAddGarments(request, reply) {
    try {
      const res = await this.service.adminSetCanAddGarments(request.params.id, request.body.allowed)
      return reply.send(success(res, 'Permission updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update the add-items permission')
    }
  }

  async adminSetExpressPickup(request, reply) {
    const { id } = request.params
    const { available } = request.body || {}
    if (available === undefined) return reply.code(400).send(error('available is required'))
    try {
      const res = await this.service.adminSetExpressPickupAvailable(id, available)
      return reply.send(success(res, 'Express pickup availability updated'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update express pickup availability')
    }
  }

  async adminCreatePickupSlot(request, reply) {
    const { id } = request.params
    try {
      const slot = await this.service.adminCreatePickupSlot(id, request.body)
      return reply.code(201).send(success(slot, 'Pickup slot created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create pickup slot')
    }
  }

  async adminUpdatePickupSlot(request, reply) {
    const { id, slotId } = request.params
    try {
      const slot = await this.service.adminUpdatePickupSlot(id, slotId, request.body)
      return reply.send(success(slot, 'Pickup slot updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update pickup slot')
    }
  }

  async adminDeletePickupSlot(request, reply) {
    const { id, slotId } = request.params
    try {
      await this.service.adminDeletePickupSlot(id, slotId)
      return reply.send(success(null, 'Pickup slot deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete pickup slot')
    }
  }

  // ─── Admin — a vendor's own services & garment rates ────────────────────
  // Thin wrappers over the same vendorId-first core the vendor's own
  // self-service catalogue endpoints use (see vendors.service.js).

  async adminGetVendorServices(request, reply) {
    const { id } = request.params
    const { status, category_id, page, limit } = request.query || {}
    try {
      const res = await this.service.adminGetVendorServices(id, { status, categoryId: category_id, page: page ? +page : 1, limit: limit ? +limit : 20 })
      return reply.send(success(res.services, 'Vendor services fetched', { total: res.total, page: res.page, limit: res.limit }))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch vendor services')
    }
  }

  async adminCreateVendorService(request, reply) {
    const { id } = request.params
    try {
      const payload = request.body || {}
      if (!payload.category_id) return reply.code(400).send(error('category_id is required'))
      const res = await this.service.adminCreateVendorService(id, payload, request.user.id)
      return reply.code(201).send(success(res, 'Service created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create service')
    }
  }

  async adminGetVendorServiceDetails(request, reply) {
    const { id, serviceId } = request.params
    try {
      const res = await this.service.adminGetVendorServiceDetails(id, serviceId)
      return reply.send(success(res, 'Service details fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch service details')
    }
  }

  async adminUpdateVendorService(request, reply) {
    const { id, serviceId } = request.params
    try {
      const res = await this.service.adminUpdateVendorService(id, serviceId, request.body || {}, request.user.id)
      return reply.send(success(res, 'Service updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update service')
    }
  }

  async adminDeleteVendorService(request, reply) {
    const { id, serviceId } = request.params
    try {
      await this.service.adminDeleteVendorService(id, serviceId)
      return reply.send(success(null, 'Service deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete service')
    }
  }

  async adminAddGarmentRate(request, reply) {
    const { id, serviceId } = request.params
    try {
      const res = await this.service.adminAddGarmentRate(id, serviceId, request.body)
      return reply.code(201).send(success(res, 'Garment rate added successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to add garment rate')
    }
  }

  async adminUpdateGarmentRate(request, reply) {
    const { id, serviceId, garmentTypeId } = request.params
    try {
      await this.service.adminUpdateGarmentRate(id, serviceId, garmentTypeId, request.body)
      return reply.send(success(null, 'Garment rate updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update garment rate')
    }
  }

  async adminDeleteGarmentRate(request, reply) {
    const { id, serviceId, garmentTypeId } = request.params
    try {
      await this.service.adminDeleteGarmentRate(id, serviceId, garmentTypeId)
      return reply.send(success(null, 'Garment rate deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete garment rate')
    }
  }

  async adminBulkUpsertGarmentRates(request, reply) {
    const { id, serviceId } = request.params
    const { garment_rates } = request.body || {}
    if (!Array.isArray(garment_rates)) return reply.code(400).send(error('garment_rates array is required'))
    try {
      await this.service.adminBulkUpsertGarmentRates(id, serviceId, garment_rates)
      return reply.send(success(null, 'Garment rates bulk upsert completed'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to bulk upsert garment rates')
    }
  }

  async adminListVendorItems(request, reply) {
    try {
      return reply.send(success(await this.service.adminListVendorItems(), 'Vendor items fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to load vendor items')
    }
  }

  async adminUpdateVendorItem(request, reply) {
    try {
      return reply.send(success(await this.service.adminUpdateVendorItem(request.params.itemId, request.body || {}, request.user.id), 'Item saved'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to save the item')
    }
  }

  async adminDefaultCatalogue(request, reply) {
    try {
      return reply.send(success(await getDefaultCatalogue(), 'Default catalogue fetched'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to load the default prices')
    }
  }

  async adminDefaultPriceSheet(request, reply) {
    try {
      const { buffer, contentType, filename } = await buildDefaultPriceSheet()
      reply.header('Content-Type', contentType)
      reply.header('Content-Disposition', `attachment; filename="${filename}"`)
      return reply.send(Buffer.from(buffer))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to build the price sheet')
    }
  }

  async adminParsePriceSheet(request, reply) {
    const data = await request.file()
    if (!data) return reply.code(400).send(error('No file provided'))
    if (!/\.xlsx$/i.test(data.filename || '')) return reply.code(400).send(error('Please upload an .xlsx file'))
    try {
      return reply.send(success(await parseDefaultPriceSheet(await data.toBuffer()), 'Price sheet read'))
    } catch (err) {
      if (err.errors) return reply.code(err.statusCode).send({ success: false, message: err.message, errors: err.errors })
      return sendCaughtError(reply, err, 'Failed to read the price sheet')
    }
  }

  async adminExportRatesTemplate(request, reply) {
    try {
      const { buffer, contentType, filename } = await this.service.adminExportRatesTemplate(request.params.id)
      reply.header('Content-Type', contentType)
      reply.header('Content-Disposition', `attachment; filename="${filename}"`)
      return reply.send(Buffer.from(buffer))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to build the rates template')
    }
  }

  async adminImportRatesSheet(request, reply) {
    const data = await request.file()
    if (!data) return reply.code(400).send(error('No file provided'))
    if (!/\.xlsx$/i.test(data.filename || '')) return reply.code(400).send(error('Please upload an .xlsx file'))
    try {
      const buffer = await data.toBuffer()
      const res = await this.service.adminImportRatesSheet(request.params.id, buffer, request.user.id)
      return reply.send(success(res, 'Rates imported successfully'))
    } catch (err) {
      if (err?.errors) {
        return reply.code(err.statusCode || 422).send({ success: false, message: err.message, code: 'IMPORT_VALIDATION_FAILED', errors: err.errors })
      }
      return sendCaughtError(reply, err, 'Failed to import rates')
    }
  }

  async getPickupSlots(request, reply) {
    try {
      const slots = await this.service.getPickupSlots(request.user.id)
      return reply.send(success(slots, 'Pickup slots fetched successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to fetch pickup slots')
    }
  }

  async createPickupSlot(request, reply) {
    try {
      const slot = await this.service.createPickupSlot(request.user.id, request.body)
      return reply.code(201).send(success(slot, 'Pickup slot created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create pickup slot')
    }
  }

  async updatePickupSlot(request, reply) {
    const { slotId } = request.params
    try {
      const slot = await this.service.updatePickupSlot(request.user.id, slotId, request.body)
      return reply.send(success(slot, 'Pickup slot updated successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to update pickup slot')
    }
  }

  async deletePickupSlot(request, reply) {
    const { slotId } = request.params
    try {
      await this.service.deletePickupSlot(request.user.id, slotId)
      return reply.send(success(null, 'Pickup slot deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete pickup slot')
    }
  }

  async createCapacityException(request, reply) {
    try {
      const exception = await this.service.createCapacityException(request.user.id, request.body)
      return reply.code(201).send(success(exception, 'Capacity exception created successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to create capacity exception')
    }
  }

  async deleteCapacityException(request, reply) {
    const { id } = request.params
    try {
      await this.service.deleteCapacityException(request.user.id, id)
      return reply.send(success(null, 'Capacity exception deleted successfully'))
    } catch (err) {
      return sendCaughtError(reply, err, 'Failed to delete capacity exception')
    }
  }
}


