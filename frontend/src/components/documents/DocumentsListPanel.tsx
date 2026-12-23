import type { ReactElement } from 'react';
import {
	Alert,
	AlertTitle,
	Box,
	Button,
	Chip,
	CircularProgress,
	Divider,
	Paper,
	Skeleton,
	Stack,
	Typography,
} from '@mui/material';
import { ErrorOutline as ErrorIcon } from '@mui/icons-material';
import {
	Assignment as DocumentIcon,
	CheckCircle as CompletedIcon,
	Download as DownloadIcon,
	Draw as CountersignIcon,
	HourglassEmpty as PendingIcon,
	Refresh as ResendIcon,
	Send as SendIcon,
	Visibility as ReviewIcon,
	WarningAmber as WarningIcon,
} from '@mui/icons-material';
import {
	DOCUMENT_AWAITING_ADMIN_SIGN_MESSAGE,
	DOCUMENT_DRAFT_PENDING_MESSAGE,
	DOCUMENT_STATUS_LABELS,
	type DocumentStatus,
	type PandaDocDocument,
	isActionRequiredStatus,
	isAwaitingAdminSignature,
	isCompletedStatus,
	isDraftStatus,
	isInactiveStatus,
	isPendingDocumentActionStatus,
	isSignableStatus,
} from '../../services/documentsApi';

interface StatusChipProps {
	status: DocumentStatus;
}

function StatusChip({ status }: StatusChipProps): ReactElement {
	const label = DOCUMENT_STATUS_LABELS[status];

	if (isCompletedStatus(status)) {
		return <Chip label={label} color="success" size="small" icon={<CompletedIcon />} />;
	}
	if (isDraftStatus(status)) {
		return <Chip label={label} color="info" size="small" icon={<PendingIcon />} />;
	}
	if (isActionRequiredStatus(status)) {
		return <Chip label={label} color="warning" size="small" icon={<PendingIcon />} />;
	}
	if (isInactiveStatus(status)) {
		return <Chip label={label} color="default" size="small" icon={<WarningIcon />} />;
	}
	return <Chip label={label} color="default" size="small" />;
}

interface DocumentCardProps {
	document: PandaDocDocument;
	readOnly?: boolean;
	userLabel?: string;
	onSign?: (doc: PandaDocDocument) => void;
	onReviewAndSend?: (doc: PandaDocDocument) => void;
	onAdminCountersign?: (doc: PandaDocDocument) => void;
	adminCountersignBusy?: boolean;
	onDownload?: (doc: PandaDocDocument) => void;
	onResend?: (doc: PandaDocDocument) => void;
}

function DocumentCard({
	document,
	readOnly = false,
	userLabel,
	onSign,
	onReviewAndSend,
	onAdminCountersign,
	adminCountersignBusy = false,
	onDownload,
	onResend,
}: DocumentCardProps): ReactElement {
	const formatDate = (dateStr: string | null): string => {
		if (dateStr === null) return '—';
		return new Date(dateStr).toLocaleDateString('en-US', {
			year: 'numeric',
			month: 'short',
			day: 'numeric',
		});
	};

	// PandaDoc rejects opening a signing session for draft / waiting-approval
	// docs. They still appear under "Action Required" so the user knows they
	// exist, but the Sign button is gated by SIGNABLE_STATUSES.
	const awaitingAdminSignature = isAwaitingAdminSignature(document);
	const canSign =
		!readOnly && onSign != null && isSignableStatus(document.status) && !awaitingAdminSignature;
	const canDownload = onDownload != null && isCompletedStatus(document.status);
	const canResend =
		!readOnly && onResend != null && (document.status === 'document.expired' || document.status === 'document.declined');
	const canReviewAndSend = onReviewAndSend != null && isDraftStatus(document.status);
	const canAdminCountersign = onAdminCountersign != null && awaitingAdminSignature;

	return (
		<Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2, transition: 'box-shadow 0.2s', '&:hover': { boxShadow: 2 } }}>
			<Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems={{ sm: 'flex-start' }}>
				<Box
					sx={{
						width: 44,
						height: 44,
						borderRadius: 2,
						backgroundColor: 'primary.light',
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						flexShrink: 0,
					}}
				>
					<DocumentIcon sx={{ color: 'primary.main' }} />
				</Box>

				<Box sx={{ flexGrow: 1, minWidth: 0 }}>
					<Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" mb={0.5}>
						<Typography variant="body1" fontWeight={600} noWrap>
							{document.name}
						</Typography>
						<StatusChip status={document.status} />
					</Stack>

					{userLabel != null && userLabel !== '' && (
						<Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
							User: {userLabel}
						</Typography>
					)}
					<Stack direction="row" spacing={3} flexWrap="wrap" sx={{ color: 'text.secondary' }}>
						<Typography variant="caption">Sent: {formatDate(document.dateSent)}</Typography>
						{document.dateCompleted !== null && (
							<Typography variant="caption">Completed: {formatDate(document.dateCompleted)}</Typography>
						)}
						{document.expirationDate !== null && (
							<Typography
								variant="caption"
								color={document.status === 'document.expired' ? 'error' : 'inherit'}
							>
								Expires: {formatDate(document.expirationDate)}
							</Typography>
						)}
					</Stack>
					{isAwaitingAdminSignature(document) && (
						<Typography variant="caption" color="warning.main" sx={{ display: 'block', mt: 0.75 }}>
							{DOCUMENT_AWAITING_ADMIN_SIGN_MESSAGE}
						</Typography>
					)}
					{isDraftStatus(document.status) && !readOnly && (
						<Alert severity="info" sx={{ mt: 1.5, py: 0 }}>
							{DOCUMENT_DRAFT_PENDING_MESSAGE}
						</Alert>
					)}
				</Box>

				<Stack direction="row" spacing={1} flexShrink={0} alignItems="center">
					{canReviewAndSend && (
						<Button
							variant="contained"
							color="success"
							size="small"
							startIcon={<SendIcon />}
							onClick={() => onReviewAndSend(document)}
						>
							Review and Send
						</Button>
					)}
					{canAdminCountersign && (
						<Button
							variant="contained"
							color="secondary"
							size="small"
							disabled={adminCountersignBusy}
							startIcon={
								adminCountersignBusy ? <CircularProgress size={16} color="inherit" /> : <CountersignIcon />
							}
							onClick={() => onAdminCountersign(document)}
						>
							Countersign as Admin
						</Button>
					)}
					{canSign && (
						<Button variant="contained" size="small" startIcon={<ReviewIcon />} onClick={() => onSign(document)}>
							Review & Sign
						</Button>
					)}
					{canDownload && (
						<Button
							variant="outlined"
							size="small"
							startIcon={<DownloadIcon />}
							onClick={() => onDownload(document)}
						>
							Download
						</Button>
					)}
					{canResend && (
						<Button
							variant="outlined"
							size="small"
							color="warning"
							startIcon={<ResendIcon />}
							onClick={() => onResend(document)}
						>
							Resend
						</Button>
					)}
				</Stack>
			</Stack>
		</Paper>
	);
}

interface DocumentSectionProps {
	title: string;
	subtitle: string;
	documents: PandaDocDocument[];
	emptyMessage: string;
	readOnly?: boolean;
	userLabelsByDocumentId?: Record<string, string>;
	onSign?: (doc: PandaDocDocument) => void;
	onReviewAndSend?: (doc: PandaDocDocument) => void;
	onAdminCountersign?: (doc: PandaDocDocument) => void;
	adminCountersignBusy?: boolean;
	onDownload?: (doc: PandaDocDocument) => void;
	onResend?: (doc: PandaDocDocument) => void;
}

function DocumentSection({
	title,
	subtitle,
	documents,
	emptyMessage,
	readOnly,
	userLabelsByDocumentId,
	onSign,
	onReviewAndSend,
	onAdminCountersign,
	adminCountersignBusy,
	onDownload,
	onResend,
}: DocumentSectionProps): ReactElement {
	return (
		<Box>
			<Stack direction="row" spacing={1} alignItems="center" mb={0.5}>
				<Typography variant="h6" fontWeight={600}>
					{title}
				</Typography>
				{documents.length > 0 && <Chip label={documents.length} size="small" color="primary" variant="outlined" />}
			</Stack>
			<Typography variant="body2" color="text.secondary" mb={2}>
				{subtitle}
			</Typography>
			{documents.length === 0 ? (
				<Paper variant="outlined" sx={{ p: 3, borderRadius: 2, textAlign: 'center', borderStyle: 'dashed' }}>
					<Typography variant="body2" color="text.secondary">
						{emptyMessage}
					</Typography>
				</Paper>
			) : (
				<Stack spacing={1.5}>
					{documents.map((doc) => (
						<DocumentCard
							key={doc.id}
							document={doc}
							readOnly={readOnly}
							userLabel={userLabelsByDocumentId?.[doc.id]}
							onSign={onSign}
							onReviewAndSend={onReviewAndSend}
							onAdminCountersign={onAdminCountersign}
							adminCountersignBusy={adminCountersignBusy}
							onDownload={onDownload}
							onResend={onResend}
						/>
					))}
				</Stack>
			)}
		</Box>
	);
}

export interface DocumentsListPanelProps {
	documents: PandaDocDocument[];
	isLoading?: boolean;
	isError?: boolean;
	readOnly?: boolean;
	/** When true, only the draft section is shown (for admin overview). */
	draftsOnly?: boolean;
	/** When true, only fund docs awaiting Admin Signer countersignature are shown. */
	awaitingAdminSignatureOnly?: boolean;
	userLabelsByDocumentId?: Record<string, string>;
	onSign?: (doc: PandaDocDocument) => void;
	onReviewAndSend?: (doc: PandaDocDocument) => void;
	onAdminCountersign?: (doc: PandaDocDocument) => void;
	/** Disables Countersign while an Admin Signer session is opening. */
	adminCountersignBusy?: boolean;
	onDownload?: (doc: PandaDocDocument) => void;
	onResend?: (doc: PandaDocDocument) => void;
}

export default function DocumentsListPanel({
	documents,
	isLoading = false,
	isError = false,
	readOnly = false,
	draftsOnly = false,
	awaitingAdminSignatureOnly = false,
	userLabelsByDocumentId,
	onSign,
	onReviewAndSend,
	onAdminCountersign,
	adminCountersignBusy = false,
	onDownload,
	onResend,
}: DocumentsListPanelProps): ReactElement {
	const awaitingAdminReview = documents.filter((d) => isDraftStatus(d.status));
	const awaitingAdminSignature = documents.filter((d) => isAwaitingAdminSignature(d));
	const actionRequired = documents.filter((d) => isPendingDocumentActionStatus(d.status));
	const completed = documents.filter((d) => isCompletedStatus(d.status));
	const inactive = documents.filter((d) => isInactiveStatus(d.status));

	// Match investor Documents page: only block UI on first load or when there is no cached data.
	// Background polling/refetch must not swap the list for skeletons (avoids jerky reloads).
	const showInitialLoading = isLoading && documents.length === 0;
	const showBlockingError = isError && documents.length === 0;

	if (showInitialLoading) {
		return (
			<Stack spacing={2}>
				<Skeleton variant="rounded" height={88} />
				<Skeleton variant="rounded" height={88} />
				<Skeleton variant="rounded" height={88} />
			</Stack>
		);
	}

	if (showBlockingError) {
		return (
			<Alert severity="error" icon={<ErrorIcon />}>
				<AlertTitle>Unable to load documents</AlertTitle>
				There was a problem loading documents. Please refresh the page or try again later.
			</Alert>
		);
	}

	const draftSection = (
		<DocumentSection
			title="Awaiting Admin Review"
			subtitle={
				draftsOnly
					? 'All draft documents across users. Select a user below to view their full document list.'
					: readOnly
						? 'Documents being prepared; not yet available for signature.'
						: 'These documents are being prepared. You will be able to sign after admin review.'
			}
			documents={awaitingAdminReview}
			emptyMessage={
				draftsOnly
					? 'No draft documents right now.'
					: readOnly
						? 'No documents are awaiting admin review for this user.'
						: 'No documents are awaiting admin review.'
			}
			readOnly={readOnly}
			userLabelsByDocumentId={userLabelsByDocumentId}
			onSign={onSign}
			onReviewAndSend={onReviewAndSend}
			onAdminCountersign={onAdminCountersign}
			adminCountersignBusy={adminCountersignBusy}
			onDownload={onDownload}
			onResend={onResend}
		/>
	);

	const awaitingAdminSignatureSection = (
		<DocumentSection
			title="Awaiting Admin Signature"
			subtitle={
				awaitingAdminSignatureOnly
					? 'Investors have signed. Countersign as Admin Signer to finalize these fund agreements.'
					: 'The investor has signed. Countersign as Admin Signer to finalize this agreement.'
			}
			documents={awaitingAdminSignature}
			emptyMessage={
				awaitingAdminSignatureOnly
					? 'No documents are waiting for admin signature right now.'
					: 'No documents are waiting for admin signature for this user.'
			}
			readOnly={readOnly}
			userLabelsByDocumentId={userLabelsByDocumentId}
			onSign={onSign}
			onReviewAndSend={onReviewAndSend}
			onAdminCountersign={onAdminCountersign}
			adminCountersignBusy={adminCountersignBusy}
			onDownload={onDownload}
			onResend={onResend}
		/>
	);

	if (draftsOnly) {
		return draftSection;
	}

	if (awaitingAdminSignatureOnly) {
		return awaitingAdminSignatureSection;
	}

	const signableActionRequired = actionRequired.filter(
		(d) => !isDraftStatus(d.status) && !isAwaitingAdminSignature(d),
	);

	return (
		<Stack spacing={4} divider={<Divider />}>
			{awaitingAdminReview.length > 0 && draftSection}
			{awaitingAdminSignature.length > 0 && awaitingAdminSignatureSection}
			<DocumentSection
				title="Action Required"
				subtitle={
					readOnly
						? 'Documents awaiting this user’s signature.'
						: 'These documents need your attention.'
				}
				documents={signableActionRequired}
				emptyMessage={
					readOnly
						? 'No documents require this user’s action right now.'
						: 'No documents require your action right now.'
				}
				readOnly={readOnly}
				onSign={onSign}
				onReviewAndSend={onReviewAndSend}
				onAdminCountersign={onAdminCountersign}
				adminCountersignBusy={adminCountersignBusy}
				onDownload={onDownload}
				onResend={onResend}
			/>
			<DocumentSection
				title="Completed"
				subtitle="Signed and completed documents available for download."
				documents={completed}
				emptyMessage="No completed documents yet."
				readOnly={readOnly}
				onSign={onSign}
				onReviewAndSend={onReviewAndSend}
				onAdminCountersign={onAdminCountersign}
				adminCountersignBusy={adminCountersignBusy}
				onDownload={onDownload}
				onResend={onResend}
			/>
			<DocumentSection
				title="Expired & Declined"
				subtitle="Documents that have expired or been declined."
				documents={inactive}
				emptyMessage="No expired or declined documents."
				readOnly={readOnly}
				onSign={onSign}
				onReviewAndSend={onReviewAndSend}
				onAdminCountersign={onAdminCountersign}
				adminCountersignBusy={adminCountersignBusy}
				onDownload={onDownload}
				onResend={onResend}
			/>
		</Stack>
	);
}
