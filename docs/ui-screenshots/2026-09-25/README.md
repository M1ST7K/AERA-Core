# AERA UI — canonical working screens — 2026-09-25

These screenshots were captured from the running AERA desktop webview at the canonical **1584×905** desktop viewport after the 2026-09-25 product UI pass.

The set uses the live demo workspace and real application routes. No mock screenshots or detached design renders are included.

## Auth

### Login

![Login](00-login.png)

### Registration

![Registration](01-register.png)

## Product

### Overview

![Overview](02-overview.png)

### Overview — Edit Mode

![Overview Edit Mode](02a-overview-edit-mode.png)

### Overview — Drag Preview

![Overview Drag Preview](02b-overview-drag-preview.png)

### Overview — Resized Widget

![Overview Resized](02c-overview-resized.png)

### Overview — Widget Library

![Overview Widget Library](02d-overview-widget-library.png)

### Overview — Widget Configuration

![Overview Widget Configuration](02e-overview-widget-config.png)

### Overview — Customized and Saved

![Overview Customized Saved](02f-overview-customized-saved.png)

### Insights

![Insights](03-insights.png)

### Funnel

![Funnel](04-funnel.png)

### Channels

![Channels](05-channels.png)

### Revenue

![Revenue](06-revenue.png)

### Customers

![Customers](07-customers.png)

### Data Quality

![Data Quality](08-data-quality.png)

### Connections

![Connections](09-connections.png)

### Connection Wizard

![Connection Wizard](10-connection-wizard.png)

### Settings

![Settings](11-settings.png)

### Connection Detail

![Connection Detail](12-connection-detail.png)

## Native production smoke

The following image was captured directly from the freshly built Windows `aera-desktop.exe` window, using the production HTTPS API configuration. This is not a browser mock or detached render.

### Native Windows login

![Native production login](13-native-production.png)

### NSIS-installed Windows login

This screenshot was captured from the executable installed by the freshly built NSIS installer into an isolated HOME-PC smoke directory. The installed process path was `E:\AERA-tools\AERA-installed-smoke\aera-desktop.exe`, the window was responsive, and the client was built against the production HTTPS API. The production auth configuration correctly hides the development demo entry point.

![NSIS-installed production login](14-nsis-installed-production.png)
