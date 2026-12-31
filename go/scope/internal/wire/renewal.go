// SPDX-License-Identifier: Apache-2.0

package wire

import issuerv1 "github.com/Work-Fort/Proto/gen/go/workfort/issuer/v1"

// The messages of a certificate renewal, between the app and the issuer.
type (
	RenewalOperation   = issuerv1.CertificateRenewalOperation
	RenewalOperator    = issuerv1.CertificateRenewalOperator
	RenewalEntry       = issuerv1.CertificateRenewalEntry
	RenewalKey         = issuerv1.CertificateRenewalKey
	RenewalStatus      = issuerv1.CertificateRenewalStatus
	RenewalEntryStatus = issuerv1.CertificateRenewalEntryStatus
	RenewalSignedEntry = issuerv1.SignedCertificateRenewalEntry
	RenewalState       = issuerv1.CertificateRenewalState
	RenewalCloseReason = issuerv1.CertificateRenewalCloseReason
	RenewalErrorCode   = issuerv1.CertificateRenewalErrorCode
	RenewalError       = issuerv1.CertificateRenewalError

	PrepareRenewalRequest       = issuerv1.PrepareCertificateRenewalRequest
	PrepareRenewalResponse      = issuerv1.PrepareCertificateRenewalResponse
	CompleteRenewalRequest      = issuerv1.CompleteCertificateRenewalRequest
	CompleteRenewalResponse     = issuerv1.CompleteCertificateRenewalResponse
	RetryRenewalInstallRequest  = issuerv1.RetryCertificateRenewalInstallRequest
	RetryRenewalInstallResponse = issuerv1.RetryCertificateRenewalInstallResponse
	GetRenewalStatusResponse    = issuerv1.GetCertificateRenewalStatusResponse
)

const (
	RenewalPending        = issuerv1.CertificateRenewalState_CERTIFICATE_RENEWAL_STATE_PENDING
	RenewalStaged         = issuerv1.CertificateRenewalState_CERTIFICATE_RENEWAL_STATE_STAGED
	RenewalPartialInstall = issuerv1.CertificateRenewalState_CERTIFICATE_RENEWAL_STATE_PARTIAL_INSTALL
	RenewalCompleted      = issuerv1.CertificateRenewalState_CERTIFICATE_RENEWAL_STATE_COMPLETED
	RenewalClosed         = issuerv1.CertificateRenewalState_CERTIFICATE_RENEWAL_STATE_CLOSED

	RenewalClosedExpired    = issuerv1.CertificateRenewalCloseReason_CERTIFICATE_RENEWAL_CLOSE_REASON_EXPIRED
	RenewalClosedSuperseded = issuerv1.CertificateRenewalCloseReason_CERTIFICATE_RENEWAL_CLOSE_REASON_SUPERSEDED

	RenewalInvalidRequest      = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_INVALID_REQUEST
	RenewalPermissionDenied    = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_PERMISSION_DENIED
	RenewalNotFound            = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_OPERATION_NOT_FOUND
	RenewalIdempotencyConflict = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_IDEMPOTENCY_CONFLICT
	RenewalInProgress          = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_OPERATION_IN_PROGRESS
	RenewalGenerationMismatch  = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_GENERATION_MISMATCH
	RenewalSuperseded          = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_SUPERSEDED
	RenewalExpired             = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_EXPIRED
	RenewalAborted             = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_ABORTED
	RenewalUploadFailed        = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_UPLOAD_FAILED
	RenewalUnavailable         = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_UNAVAILABLE
	// RenewalActivationNotObserved: uploaded, but the CAs don't show it in use (yet).
	RenewalActivationNotObserved = issuerv1.CertificateRenewalErrorCode_CERTIFICATE_RENEWAL_ERROR_CODE_ACTIVATION_NOT_OBSERVED
)
