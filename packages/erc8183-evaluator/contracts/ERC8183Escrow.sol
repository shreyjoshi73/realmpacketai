// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) external returns (bool);
}

/**
 * @title ERC8183Escrow
 * @notice Minimal, spec-compliant ERC-8183 Agentic Commerce escrow contract.
 *         Lifecycle: Open -> Funded -> Submitted -> Completed | Rejected | Expired.
 */
contract ERC8183Escrow {
    enum JobStatus {
        Open,
        Funded,
        Submitted,
        Completed,
        Rejected,
        Expired
    }

    struct Job {
        uint256 id;
        address client;
        address provider;
        address evaluator;
        string description;
        uint256 budget;
        uint256 expiredAt;
        JobStatus status;
        address hook;
        bytes32 deliverable;
        bytes32 reason;
    }

    IERC20 public immutable paymentToken;
    uint256 public nextJobId = 1;
    mapping(uint256 => Job) private _jobs;
    bool private _locked;

    event JobCreated(
        uint256 indexed jobId,
        address indexed client,
        address indexed provider,
        address evaluator,
        uint256 expiredAt
    );
    event ProviderSet(uint256 indexed jobId, address indexed provider);
    event BudgetSet(uint256 indexed jobId, uint256 amount);
    event JobFunded(
        uint256 indexed jobId,
        address indexed client,
        uint256 amount
    );
    event JobSubmitted(
        uint256 indexed jobId,
        address indexed provider,
        bytes32 deliverable
    );
    event JobCompleted(
        uint256 indexed jobId,
        address indexed evaluator,
        bytes32 reason
    );
    event JobRejected(
        uint256 indexed jobId,
        address indexed rejector,
        bytes32 reason
    );
    event JobExpired(uint256 indexed jobId, uint256 refundedAmount);

    error JobNotFound(uint256 jobId);
    error InvalidStatus(JobStatus actual);
    error Unauthorized();
    error InvalidAddress();
    error InvalidExpiry();
    error InvalidAmount();
    error InvalidDeliverable();
    error ProviderNotSet();
    error BudgetMismatch(uint256 expected, uint256 actual);
    error NotExpired(uint256 expiredAt, uint256 currentTimestamp);
    error JobAlreadyExpired(uint256 expiredAt, uint256 currentTimestamp);
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address paymentToken_) {
        if (paymentToken_ == address(0)) revert InvalidAddress();
        paymentToken = IERC20(paymentToken_);
    }

    function createJob(
        address provider,
        address evaluator,
        uint256 expiredAt,
        string calldata description,
        address hook
    ) external returns (uint256 jobId) {
        if (evaluator == address(0)) revert InvalidAddress();
        if (expiredAt <= block.timestamp) revert InvalidExpiry();

        jobId = nextJobId++;
        _jobs[jobId] = Job({
            id: jobId,
            client: msg.sender,
            provider: provider,
            evaluator: evaluator,
            description: description,
            budget: 0,
            expiredAt: expiredAt,
            status: JobStatus.Open,
            hook: hook,
            deliverable: bytes32(0),
            reason: bytes32(0)
        });

        emit JobCreated(jobId, msg.sender, provider, evaluator, expiredAt);
    }

    function setProvider(
        uint256 jobId,
        address provider,
        bytes calldata /* optParams */
    ) external {
        Job storage job = _requireJob(jobId);
        if (job.status != JobStatus.Open) revert InvalidStatus(job.status);
        if (msg.sender != job.client) revert Unauthorized();
        if (provider == address(0)) revert InvalidAddress();

        job.provider = provider;
        emit ProviderSet(jobId, provider);
    }

    function setBudget(
        uint256 jobId,
        uint256 amount,
        bytes calldata /* optParams */
    ) external {
        Job storage job = _requireJob(jobId);
        if (job.status != JobStatus.Open) revert InvalidStatus(job.status);
        if (
            msg.sender != job.client &&
            (job.provider == address(0) || msg.sender != job.provider)
        ) {
            revert Unauthorized();
        }
        if (amount == 0) revert InvalidAmount();

        job.budget = amount;
        emit BudgetSet(jobId, amount);
    }

    function fund(
        uint256 jobId,
        uint256 expectedBudget,
        bytes calldata /* optParams */
    ) external nonReentrant {
        Job storage job = _requireJob(jobId);
        if (job.status != JobStatus.Open) revert InvalidStatus(job.status);
        if (msg.sender != job.client) revert Unauthorized();
        if (block.timestamp >= job.expiredAt) {
            revert JobAlreadyExpired(job.expiredAt, block.timestamp);
        }
        if (job.provider == address(0)) revert ProviderNotSet();
        if (job.budget == 0) revert InvalidAmount();
        if (job.budget != expectedBudget) {
            revert BudgetMismatch(expectedBudget, job.budget);
        }

        uint256 amount = job.budget;
        job.status = JobStatus.Funded;
        _safeTransferFrom(msg.sender, address(this), amount);

        emit JobFunded(jobId, msg.sender, amount);
    }

    function submit(
        uint256 jobId,
        bytes32 deliverable,
        bytes calldata /* optParams */
    ) external {
        Job storage job = _requireJob(jobId);
        if (job.status != JobStatus.Funded) revert InvalidStatus(job.status);
        if (msg.sender != job.provider) revert Unauthorized();
        if (block.timestamp >= job.expiredAt) {
            revert JobAlreadyExpired(job.expiredAt, block.timestamp);
        }
        if (deliverable == bytes32(0)) revert InvalidDeliverable();

        job.deliverable = deliverable;
        job.status = JobStatus.Submitted;

        emit JobSubmitted(jobId, msg.sender, deliverable);
    }

    function complete(
        uint256 jobId,
        bytes32 reason,
        bytes calldata /* optParams */
    ) external nonReentrant {
        Job storage job = _requireJob(jobId);
        if (job.status != JobStatus.Submitted) revert InvalidStatus(job.status);
        if (msg.sender != job.evaluator) revert Unauthorized();

        uint256 amount = job.budget;
        address provider = job.provider;
        job.reason = reason;
        job.status = JobStatus.Completed;

        _safeTransfer(provider, amount);

        emit JobCompleted(jobId, msg.sender, reason);
    }

    function reject(
        uint256 jobId,
        bytes32 reason,
        bytes calldata /* optParams */
    ) external nonReentrant {
        Job storage job = _requireJob(jobId);
        JobStatus status = job.status;
        bool shouldRefund;

        if (status == JobStatus.Open) {
            if (msg.sender != job.client) revert Unauthorized();
            shouldRefund = false;
        } else if (status == JobStatus.Funded) {
            if (msg.sender != job.client && msg.sender != job.evaluator) {
                revert Unauthorized();
            }
            shouldRefund = true;
        } else if (status == JobStatus.Submitted) {
            if (msg.sender != job.evaluator) revert Unauthorized();
            shouldRefund = true;
        } else {
            revert InvalidStatus(status);
        }

        uint256 amount = job.budget;
        address client = job.client;
        job.reason = reason;
        job.status = JobStatus.Rejected;

        if (shouldRefund && amount > 0) {
            _safeTransfer(client, amount);
        }

        emit JobRejected(jobId, msg.sender, reason);
    }

    function claimRefund(uint256 jobId) external nonReentrant {
        Job storage job = _requireJob(jobId);
        JobStatus status = job.status;

        if (
            status != JobStatus.Open &&
            status != JobStatus.Funded &&
            status != JobStatus.Submitted
        ) {
            revert InvalidStatus(status);
        }
        if (block.timestamp < job.expiredAt) {
            revert NotExpired(job.expiredAt, block.timestamp);
        }

        uint256 refundedAmount = status == JobStatus.Open ? 0 : job.budget;
        address client = job.client;
        job.status = JobStatus.Expired;

        if (refundedAmount > 0) {
            _safeTransfer(client, refundedAmount);
        }

        emit JobExpired(jobId, refundedAmount);
    }

    function getJob(uint256 jobId) external view returns (Job memory) {
        return _requireJob(jobId);
    }

    function _requireJob(uint256 jobId) internal view returns (Job storage job) {
        job = _jobs[jobId];
        if (job.id == 0) revert JobNotFound(jobId);
    }

    function _safeTransfer(address to, uint256 amount) internal {
        (bool ok, bytes memory data) = address(paymentToken).call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) {
            revert TransferFailed();
        }
    }

    function _safeTransferFrom(
        address from,
        address to,
        uint256 amount
    ) internal {
        (bool ok, bytes memory data) = address(paymentToken).call(
            abi.encodeWithSelector(
                IERC20.transferFrom.selector,
                from,
                to,
                amount
            )
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) {
            revert TransferFailed();
        }
    }
}
