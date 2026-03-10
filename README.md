# DevSecOps Pre-Commit Security Pipeline

This repository implements a **security pipeline** that automatically scans code before it is committed.

The security checks target the **virtual-event-platform** project and are executed using a **Git pre-commit hook**.

The pipeline integrates the following security layers:

- **SAST (Static Application Security Testing)** – ESLint + security rules
- **SCA (Software Composition Analysis)** – npm audit
- **Secret Scanning** – TruffleHog
- **Automation** – Git pre-commit hooks via Husky

---

# Project Structure


sc-events-cdk
│
├── .husky
│ └── pre-commit
│
├── virtual-event-platform
│ ├── eslint.config.mjs
│ ├── package.json
│ └── src
│
└── README.md


All security scans target:


virtual-event-platform


---

# Security Pipeline

When a developer runs:


git commit


The following checks run automatically:


git commit
│
▼
Pre-Commit Hook
│
├── ESLint → SAST
├── npm audit → SCA
└── TruffleHog → Secret Scanning


If any check fails, the commit will be blocked.

---

# Installing the Security Tools

Navigate to the repository:


cd sc-events-cdk


---

# Install SAST (ESLint)

Navigate to the application folder:


cd virtual-event-platform


Install ESLint and required plugins:


npm install eslint @eslint/js eslint-plugin-security @typescript-eslint/parser @typescript-eslint/eslint-plugin globals --save-dev


Verify ESLint:


npx eslint .


---

# Install SCA (npm audit)

No additional installation is required because `npm audit` is included with npm.

Run manually with:


npm audit


---

# Install Secret Scanning (TruffleHog)

Download TruffleHog and place it in:


C:\tools\trufflehog.exe


Or install using pip:


pip install trufflehog


Verify installation:


trufflehog --help


---

# Pre-Commit Security Hook

The security pipeline is implemented in:


.husky/pre-commit


This script automatically runs:


ESLint (SAST)

npm audit (SCA)

TruffleHog (Secret scanning)


Example output:


Running Pre-Commit Security Checks...

[1/3] Running ESLint (SAST)...
[2/3] Running npm audit (SCA)...
[3/3] Running TruffleHog (Secret Scanning)...

All checks passed. Proceeding with commit.


---

# Git Commands for Pushing Changes

Stage files:


git add .


Commit changes:


git commit -m "commit message"


Push to remote branch:


git push origin dev


---

# Benefits

This implementation follows **Shift-Left Security**, ensuring that security issues are detected before code enters the repository.

Benefits include:

- Prevents insecure code from being committed
- Detects vulnerable dependencies early
- Prevents credential leaks
- Improves code quality
- Automates security enforcement