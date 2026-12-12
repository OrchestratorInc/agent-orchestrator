# escape=`
FROM mcr.microsoft.com/windows/server:ltsc2022
COPY dist/chrome-win64/ C:/rbpoc/chrome-win64/
# The Chrome for Testing zip needs the installer's RX grants for chromeInstallFiles and lpacChromeInstallFiles.
# https://github.com/chromium/chromium/blob/158.0.8127.88/chrome/installer/setup/dynamic_patch_component_unittest.cc#L48-L55
RUN ["icacls.exe", "C:\\rbpoc\\chrome-win64", "/grant", `
     "*S-1-15-3-1024-3424233489-972189580-2057154623-747635277-1604371224-316187997-3786583170-1043257646:(OI)(CI)RX", `
     "*S-1-15-3-1024-2302894289-466761758-1166120688-1039016420-2430351297-4240214049-4028510897-3317428798:(OI)(CI)RX"]
COPY dist/agent-browser/ C:/rbpoc/agent-browser/
COPY dist/rbhost.exe C:/rbpoc/rbhost.exe
COPY dist/rbbridge.exe C:/rbpoc/rbbridge.exe
COPY Prepare-Profile.ps1 C:/rbpoc/Prepare-Profile.ps1
USER ContainerUser
WORKDIR C:/Users/ContainerUser
ENTRYPOINT ["C:\\rbpoc\\rbhost.exe", "-addr", "127.0.0.1:8080", "-chrome", "C:\\rbpoc\\chrome-win64\\chrome.exe", "-ab", "C:\\rbpoc\\agent-browser\\agent-browser.exe", "-data", "C:\\Users\\ContainerUser\\AppData\\Local\\rbpoc\\state"]
