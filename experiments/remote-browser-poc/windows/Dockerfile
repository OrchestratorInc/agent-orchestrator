# escape=`
FROM mcr.microsoft.com/windows/server:ltsc2022
COPY dist/chrome-win64/ C:/rbpoc/chrome-win64/
COPY dist/agent-browser/ C:/rbpoc/agent-browser/
COPY dist/rbhost.exe C:/rbpoc/rbhost.exe
USER ContainerUser
WORKDIR C:/Users/ContainerUser
EXPOSE 8080
ENTRYPOINT ["C:\\rbpoc\\rbhost.exe", "-addr", ":8080", "-chrome", "C:\\rbpoc\\chrome-win64\\chrome.exe", "-ab", "C:\\rbpoc\\agent-browser\\agent-browser.exe", "-data", "C:\\Users\\ContainerUser\\AppData\\Local\\rbpoc"]
