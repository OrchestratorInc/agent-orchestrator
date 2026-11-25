# escape=`
FROM mcr.microsoft.com/windows/server:ltsc2022
SHELL ["powershell", "-NoLogo", "-NoProfile", "-Command", "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';"]

# Chrome for Testing's win64 distribution. Verify the complete archive, including its DLLs.
RUN $archive = Join-Path $env:TEMP 'chrome-win64.zip'; `
    Invoke-WebRequest -UseBasicParsing 'https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/win64/chrome-win64.zip' -OutFile $archive; `
    if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne 'FDA73CA9FFC7F02C5C85165CB472152540A76A7CECD8EC11314EA781E4454109') { throw 'Chrome for Testing checksum mismatch' }; `
    Expand-Archive -LiteralPath $archive -DestinationPath C:/rbpoc; `
    Remove-Item -LiteralPath $archive
COPY dist/agent-browser/ C:/rbpoc/agent-browser/
COPY dist/rbhost.exe C:/rbpoc/rbhost.exe
USER ContainerUser
WORKDIR C:/Users/ContainerUser
EXPOSE 8080
ENTRYPOINT ["C:\\rbpoc\\rbhost.exe", "-addr", ":8080", "-chrome", "C:\\rbpoc\\chrome-win64\\chrome.exe", "-ab", "C:\\rbpoc\\agent-browser\\agent-browser.exe", "-data", "C:\\Users\\ContainerUser\\AppData\\Local\\rbpoc"]
