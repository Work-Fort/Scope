// SPDX-License-Identifier: Apache-2.0

// Package sentinelv1 is workfort.sentinel.v1 for the two sides of an enrolled computer,
// its root service and the desktop app: the messages, and how they become bytes.
package sentinelv1

import (
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	commonv1 "github.com/Work-Fort/Proto/gen/go/workfort/common/v1"
	sentinelv1 "github.com/Work-Fort/Proto/gen/go/workfort/sentinel/v1"
)

type (
	Message                                  = proto.Message
	Problem                                  = commonv1.Problem
	Timestamp                                = timestamppb.Timestamp
	BeginEnrollmentRequest                   = sentinelv1.BeginEnrollmentRequest
	BeginEnrollmentResponse                  = sentinelv1.BeginEnrollmentResponse
	CheckInRequest                           = sentinelv1.CheckInRequest
	CheckInResponse                          = sentinelv1.CheckInResponse
	ClaimActionRequest                       = sentinelv1.ClaimActionRequest
	ClaimActionResponse                      = sentinelv1.ClaimActionResponse
	ClaimEnrollmentRequest                   = sentinelv1.ClaimEnrollmentRequest
	ClaimEnrollmentResponse                  = sentinelv1.ClaimEnrollmentResponse
	ConfirmEnrollmentRequest                 = sentinelv1.ConfirmEnrollmentRequest
	ConfirmEnrollmentResponse                = sentinelv1.ConfirmEnrollmentResponse
	DeviceClass                              = sentinelv1.DeviceClass
	DeviceCredential                         = sentinelv1.DeviceCredential
	DeviceFacts                              = sentinelv1.DeviceFacts
	DeviceOperation                          = sentinelv1.DeviceOperation
	DevicePublicKey                          = sentinelv1.DevicePublicKey
	DeviceRequestProof                       = sentinelv1.DeviceRequestProof
	DiagnosticAction                         = sentinelv1.DiagnosticAction
	DiskUsage                                = sentinelv1.DiskUsage
	EnrollmentBinding                        = sentinelv1.EnrollmentBinding
	FullSystemUpgrade                        = sentinelv1.FullSystemUpgrade
	GetDeviceClassResponse                   = sentinelv1.GetDeviceClassResponse
	GetDeviceResponse                        = sentinelv1.GetDeviceResponse
	Device                                   = sentinelv1.Device
	HardwarePosture                          = sentinelv1.HardwarePosture
	LocalActivity                            = sentinelv1.LocalActivity
	LocalDeviceStatus                        = sentinelv1.LocalDeviceStatus
	ManagedAction                            = sentinelv1.ManagedAction
	NormalizedAction                         = sentinelv1.NormalizedAction
	NormalizedAction_Diagnostic              = sentinelv1.NormalizedAction_Diagnostic
	NormalizedAction_FullUpgrade             = sentinelv1.NormalizedAction_FullUpgrade
	NormalizedAction_Managed                 = sentinelv1.NormalizedAction_Managed
	NormalizedAction_Restart                 = sentinelv1.NormalizedAction_Restart
	NormalizedAction_TargetedUpdate          = sentinelv1.NormalizedAction_TargetedUpdate
	NoticeDelivery                           = sentinelv1.NoticeDelivery
	OperationStatus                          = sentinelv1.OperationStatus
	OutputChunk                              = sentinelv1.OutputChunk
	PackageInventorySummary                  = sentinelv1.PackageInventorySummary
	PendingAction                            = sentinelv1.PendingAction
	ReleaseAckRequest                        = sentinelv1.ReleaseAckRequest
	ReleaseAckResponse                       = sentinelv1.ReleaseAckResponse
	ReleaseDirective                         = sentinelv1.ReleaseDirective
	RenewDeviceCredentialRequest             = sentinelv1.RenewDeviceCredentialRequest
	RenewDeviceCredentialResponse            = sentinelv1.RenewDeviceCredentialResponse
	RenewDeviceCredentialResponse_Credential = sentinelv1.RenewDeviceCredentialResponse_Credential
	RenewDeviceCredentialResponse_Release    = sentinelv1.RenewDeviceCredentialResponse_Release
	ReportResultRequest                      = sentinelv1.ReportResultRequest
	ReportResultResponse                     = sentinelv1.ReportResultResponse
	RestartAction                            = sentinelv1.RestartAction
	RestartDecision                          = sentinelv1.RestartDecision
	RestartDecisionRequest                   = sentinelv1.RestartDecisionRequest
	RestartDecisionResponse                  = sentinelv1.RestartDecisionResponse
	RestartNotice                            = sentinelv1.RestartNotice
	RestartPolicy                            = sentinelv1.RestartPolicy
	ScopeClientInfo                          = sentinelv1.ScopeClientInfo
	TargetedPackageUpdate                    = sentinelv1.TargetedPackageUpdate
	VerificationResult                       = sentinelv1.VerificationResult

	DeviceKeyAlgorithm           = sentinelv1.DeviceKeyAlgorithm
	KeyProtection                = sentinelv1.KeyProtection
	EnrollmentScope              = sentinelv1.EnrollmentScope
	ReportedFormFactor           = sentinelv1.ReportedFormFactor
	DeviceState                  = sentinelv1.DeviceState
	OsFamily                     = sentinelv1.OsFamily
	PackageManager               = sentinelv1.PackageManager
	PackageCheckResult           = sentinelv1.PackageCheckResult
	SecureBootState              = sentinelv1.SecureBootState
	Tpm2State                    = sentinelv1.Tpm2State
	DiskEncryptionState          = sentinelv1.DiskEncryptionState
	DeviceOperationState         = sentinelv1.DeviceOperationState
	FailureReason                = sentinelv1.FailureReason
	OperationVerificationOutcome = sentinelv1.OperationVerificationOutcome
	OutputStream                 = sentinelv1.OutputStream
	DiagnosticKind               = sentinelv1.DiagnosticKind
	NoticeDeliveryChannel        = sentinelv1.NoticeDeliveryChannel
	RestartChoice                = sentinelv1.RestartChoice
	LocalActivityKind            = sentinelv1.LocalActivityKind
)

const (
	KeyEd25519 = sentinelv1.DeviceKeyAlgorithm_DEVICE_KEY_ALGORITHM_ED25519

	SoftwareRootOnly = sentinelv1.KeyProtection_KEY_PROTECTION_SOFTWARE_ROOT_ONLY

	ScopeFullMachine = sentinelv1.EnrollmentScope_ENROLLMENT_SCOPE_FULL_MACHINE

	FormFactorLaptop  = sentinelv1.ReportedFormFactor_REPORTED_FORM_FACTOR_LAPTOP
	FormFactorDesktop = sentinelv1.ReportedFormFactor_REPORTED_FORM_FACTOR_DESKTOP
	FormFactorServer  = sentinelv1.ReportedFormFactor_REPORTED_FORM_FACTOR_SERVER
	FormFactorUnknown = sentinelv1.ReportedFormFactor_REPORTED_FORM_FACTOR_UNKNOWN

	DeviceUnspecified       = sentinelv1.DeviceState_DEVICE_STATE_UNSPECIFIED
	DeviceOnline            = sentinelv1.DeviceState_DEVICE_STATE_ONLINE
	DeviceOffline           = sentinelv1.DeviceState_DEVICE_STATE_OFFLINE
	DeviceWaitingForRestart = sentinelv1.DeviceState_DEVICE_STATE_WAITING_FOR_RESTART
	DeviceReleasePending    = sentinelv1.DeviceState_DEVICE_STATE_RELEASE_PENDING
	DeviceReleased          = sentinelv1.DeviceState_DEVICE_STATE_RELEASED

	OsUnspecified = sentinelv1.OsFamily_OS_FAMILY_UNSPECIFIED
	OsFedora      = sentinelv1.OsFamily_OS_FAMILY_FEDORA
	OsArch        = sentinelv1.OsFamily_OS_FAMILY_ARCH
	OsOmarchy     = sentinelv1.OsFamily_OS_FAMILY_OMARCHY
	OsDebian      = sentinelv1.OsFamily_OS_FAMILY_DEBIAN
	OsUbuntu      = sentinelv1.OsFamily_OS_FAMILY_UBUNTU
	OsOther       = sentinelv1.OsFamily_OS_FAMILY_OTHER

	ManagerUnspecified = sentinelv1.PackageManager_PACKAGE_MANAGER_UNSPECIFIED
	ManagerDnf         = sentinelv1.PackageManager_PACKAGE_MANAGER_DNF
	ManagerPacman      = sentinelv1.PackageManager_PACKAGE_MANAGER_PACMAN

	CheckUnspecified = sentinelv1.PackageCheckResult_PACKAGE_CHECK_RESULT_UNSPECIFIED
	CheckSucceeded   = sentinelv1.PackageCheckResult_PACKAGE_CHECK_RESULT_SUCCEEDED
	CheckFailed      = sentinelv1.PackageCheckResult_PACKAGE_CHECK_RESULT_FAILED

	SecureBootUnspecified = sentinelv1.SecureBootState_SECURE_BOOT_STATE_UNSPECIFIED
	SecureBootEnabled     = sentinelv1.SecureBootState_SECURE_BOOT_STATE_ENABLED
	SecureBootDisabled    = sentinelv1.SecureBootState_SECURE_BOOT_STATE_DISABLED
	SecureBootUnsupported = sentinelv1.SecureBootState_SECURE_BOOT_STATE_UNSUPPORTED

	Tpm2Unspecified = sentinelv1.Tpm2State_TPM2_STATE_UNSPECIFIED
	Tpm2Available   = sentinelv1.Tpm2State_TPM2_STATE_AVAILABLE
	Tpm2Absent      = sentinelv1.Tpm2State_TPM2_STATE_ABSENT

	DiskUnspecified  = sentinelv1.DiskEncryptionState_DISK_ENCRYPTION_STATE_UNSPECIFIED
	DiskEncrypted    = sentinelv1.DiskEncryptionState_DISK_ENCRYPTION_STATE_ENCRYPTED
	DiskNotEncrypted = sentinelv1.DiskEncryptionState_DISK_ENCRYPTION_STATE_NOT_ENCRYPTED

	OperationUnspecified       = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_UNSPECIFIED
	OperationClaimed           = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_CLAIMED
	OperationRunning           = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_RUNNING
	OperationWaitingForRestart = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_WAITING_FOR_RESTART
	OperationVerifying         = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_VERIFYING
	OperationSucceeded         = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_SUCCEEDED
	OperationFailed            = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_FAILED
	OperationUncertain         = sentinelv1.DeviceOperationState_DEVICE_OPERATION_STATE_UNCERTAIN

	FailureUnspecified        = sentinelv1.FailureReason_FAILURE_REASON_UNSPECIFIED
	FailureDiskFull           = sentinelv1.FailureReason_FAILURE_REASON_DISK_FULL
	FailureDownloadFailed     = sentinelv1.FailureReason_FAILURE_REASON_DOWNLOAD_FAILED
	FailurePackageConflict    = sentinelv1.FailureReason_FAILURE_REASON_PACKAGE_CONFLICT
	FailureVerificationFailed = sentinelv1.FailureReason_FAILURE_REASON_VERIFICATION_FAILED
	FailureUnknown            = sentinelv1.FailureReason_FAILURE_REASON_UNKNOWN

	VerificationPassed = sentinelv1.OperationVerificationOutcome_OPERATION_VERIFICATION_OUTCOME_PASSED
	VerificationFailed = sentinelv1.OperationVerificationOutcome_OPERATION_VERIFICATION_OUTCOME_FAILED

	OutputStdout = sentinelv1.OutputStream_OUTPUT_STREAM_STDOUT

	DiagnosticPackageVersions = sentinelv1.DiagnosticKind_DIAGNOSTIC_KIND_PACKAGE_VERSIONS
	DiagnosticPendingUpdates  = sentinelv1.DiagnosticKind_DIAGNOSTIC_KIND_PENDING_UPDATES
	DiagnosticServiceStatus   = sentinelv1.DiagnosticKind_DIAGNOSTIC_KIND_SERVICE_STATUS
	DiagnosticSystemLog       = sentinelv1.DiagnosticKind_DIAGNOSTIC_KIND_SYSTEM_LOG
	DiagnosticDiskSpace       = sentinelv1.DiagnosticKind_DIAGNOSTIC_KIND_DISK_SPACE

	DeliveryUnspecified        = sentinelv1.NoticeDeliveryChannel_NOTICE_DELIVERY_CHANNEL_UNSPECIFIED
	DeliveryDesktop            = sentinelv1.NoticeDeliveryChannel_NOTICE_DELIVERY_CHANNEL_DESKTOP
	DeliveryTerminalBestEffort = sentinelv1.NoticeDeliveryChannel_NOTICE_DELIVERY_CHANNEL_TERMINAL_BEST_EFFORT
	DeliveryNone               = sentinelv1.NoticeDeliveryChannel_NOTICE_DELIVERY_CHANNEL_NONE

	ChoiceRestartNow = sentinelv1.RestartChoice_RESTART_CHOICE_RESTART_NOW
	ChoiceDefer      = sentinelv1.RestartChoice_RESTART_CHOICE_DEFER

	ActivitySupport       = sentinelv1.LocalActivityKind_LOCAL_ACTIVITY_KIND_SUPPORT
	ActivityUpdate        = sentinelv1.LocalActivityKind_LOCAL_ACTIVITY_KIND_UPDATE
	ActivityManagedAction = sentinelv1.LocalActivityKind_LOCAL_ACTIVITY_KIND_MANAGED_ACTION
)
